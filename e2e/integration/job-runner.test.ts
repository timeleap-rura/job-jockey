// Job execution end to end, as in an AWS environment: the API (createApp with the AWS adapters)
// starts the job-runner state machine in MiniStack, whose steps (the runner-steps bundle) run the
// sample job Lambda and record the execution in PostgreSQL; final statuses arrive through
// EventBridge at the orchestrator bundle, and EventBridge Scheduler starts scheduled runs.

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { PutSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { DescribeExecutionCommand, SFNClient, StartExecutionCommand } from "@aws-sdk/client-sfn";
import { createApp } from "@job-scheduler/api/app";
import { executionServiceFromEnv } from "@job-scheduler/core/aws";
import { createDb, type Db, schema } from "@job-scheduler/core/db";
import { prepareRun } from "@job-scheduler/core/executions";
import type { CognitoAccessTokenPayload } from "aws-jwt-verify/jwt-model";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  applyLocalConfig,
  type LocalEnvironment,
  startLocalEnvironment,
} from "../support/environment.ts";
import { clientConfig } from "../support/ministack.ts";
import { bundles } from "../support/paths.ts";

type Execution = {
  id: string;
  status: string;
  queuedAt: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  trigger: string;
  schedule: string | null;
  scheduledAt: string | null;
  output: unknown;
  error: { error: string; cause: string | null } | null;
  attempts: { attempt: number; status: string }[];
};

const ACCOUNT = "000000000000";
const job = (name: string, spec: string) => `apiVersion: job-scheduler/v1
kind: Job
metadata:
  name: ${name}
  ownerTeam: e2e
spec:
  runner: lambda
  target:
    functionArn: arn:aws:lambda:ap-northeast-1:\${AWS_ACCOUNT_ID}:function:sample-job
  input: { job: ${name} }
  manualRun:
    overridable: [input]
${spec}`;

const files = {
  "envs/local.yaml": `apiVersion: job-scheduler/v1
kind: Environment
metadata:
  name: local
spec:
  variables:
    AWS_ACCOUNT_ID: "${ACCOUNT}"`,
  "jobs/quick.yaml": job(
    "quick",
    "  retry: { maxAttempts: 1, intervalSeconds: 1, backoffRate: 1 }",
  ),
  "jobs/exclusive.yaml": job("exclusive", "  concurrency: { policy: skip, max: 1 }"),
  "jobs/ticking.yaml": job(
    "ticking",
    "  schedules:\n    - name: every-minute\n      rate: 1 minute\n      input: { from: schedule }",
  ),
  "jobs/doomed.yaml": job("doomed", ""),
  "jobs/queued.yaml": job("queued", "  concurrency: { policy: queue, max: 1 }"),
  "jobs/noisy.yaml": job(
    "noisy",
    `  notifications:
    - on: [failure, long_running]
      destination: e2e-alerts
      longRunningAfterSeconds: 600`,
  ),
  // The secret is created by infra/envs/local; its value is pointed at this suite's receiver.
  "notifications/e2e-alerts.yaml": `apiVersion: job-scheduler/v1
kind: NotificationDestination
metadata:
  name: e2e-alerts
spec:
  slack:
    webhookSecret: job-scheduler/slack/local-alerts`,
};

let environment: LocalEnvironment;
let db: Db;
let sfn: SFNClient;
let app: ReturnType<typeof createApp>;

beforeAll(async () => {
  environment = await startLocalEnvironment();
  await applyLocalConfig(environment.env, files);
  db = createDb({ driver: "postgres", url: environment.databaseUrl });
  sfn = new SFNClient(clientConfig(environment.endpoint));
  const operator = {
    sub: "sub-1",
    client_id: "spa",
    username: "e2e_operator",
    roles: ["operator"],
  } as unknown as CognitoAccessTokenPayload;
  app = createApp({
    verifier: { verify: async () => operator },
    executions: () => executionServiceFromEnv(environment.env, db),
  });
});

afterAll(async () => {
  await environment?.stop();
});

const api = async (method: string, path: string, body?: unknown) => {
  const res = await app.request(`/api/v1${path}`, {
    method,
    headers: {
      authorization: "Bearer t",
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: (await res.json()) as unknown };
};
const run = async (jobName: string, input: object = {}) => {
  const res = await api("POST", `/jobs/${jobName}/runs`, { input });
  expect(res.status).toBe(202);
  return res.body as Execution;
};
const execution = async (id: string) => (await api("GET", `/executions/${id}`)).body as Execution;

async function waitFor<T>(
  what: string,
  get: () => Promise<T>,
  done: (v: T) => boolean,
  ms = 60_000,
) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await get();
    if (done(value)) return value;
    if (Date.now() > deadline)
      throw new Error(`timed out waiting for ${what}: ${JSON.stringify(value)}`);
    await new Promise((r) => setTimeout(r, 500));
  }
}
const until = (id: string, statuses: string[]) =>
  waitFor(
    `execution ${id} to be ${statuses}`,
    () => execution(id),
    (e) => statuses.includes(e.status),
  );
const workflowStatus = async (id: string) =>
  (
    await sfn.send(
      new DescribeExecutionCommand({
        executionArn: `${environment.env.JOB_RUNNER_ARN?.replace(":stateMachine:", ":execution:")}:${id}`,
      }),
    )
  ).status;

describe("manual runs", () => {
  it("run the job and record its output, attempts and logs", async () => {
    const started = await run("quick", { hello: "world" });
    expect(started.status).toBe("PENDING");
    const done = await until(started.id, ["SUCCEEDED", "FAILED"]);
    expect(done).toMatchObject({
      status: "SUCCEEDED",
      trigger: "manual",
      output: { ok: true, input: { job: "quick", hello: "world" } },
      attempts: [{ attempt: 1, status: "SUCCEEDED" }],
    });
    expect(await workflowStatus(started.id)).toBe("SUCCEEDED");

    const logs = await waitFor(
      "the job's logs",
      async () =>
        (await api("GET", `/executions/${started.id}/logs`)).body as {
          events: { message: string }[];
        },
      (l) => l.events.some((e) => e.message.includes("sample job ran")),
    );
    const line = logs.events.find((e) => e.message.includes("sample job ran"))?.message ?? "";
    // The job got the input merged over the job's, and the execution context.
    expect(JSON.parse(line).event).toEqual({
      input: { job: "quick", hello: "world" },
      context: {
        executionId: started.id,
        jobName: "quick",
        trigger: "manual",
        scheduledAt: null,
        attempt: 1,
        pipelineRunId: null,
        nodeId: null,
      },
    });
  });

  it("retry failed attempts, then fail the execution and the workflow", async () => {
    const started = await run("quick", { fail: true });
    const done = await until(started.id, ["SUCCEEDED", "FAILED"]);
    expect(done.status).toBe("FAILED");
    expect(done.attempts.map((a) => a.status)).toEqual(["FAILED", "FAILED"]);
    expect(done.error?.cause).toContain("sample job failed as asked");
    expect(await workflowStatus(started.id)).toBe("FAILED");
  });

  it("can be stopped while running", async () => {
    const started = await run("quick", { sleepSeconds: 60 });
    await until(started.id, ["RUNNING"]);
    const stopped = await api("POST", `/executions/${started.id}/stop`);
    expect(stopped.status).toBe(202);
    expect(stopped.body).toMatchObject({
      status: "ABORTED",
      error: { cause: "stopped by user:e2e_operator" },
    });
    expect(await workflowStatus(started.id)).toBe("ABORTED");
    expect((await api("POST", `/executions/${started.id}/stop`)).status).toBe(409);
  });

  it("are skipped when the job's concurrency limit is reached", async () => {
    const first = await run("exclusive", { sleepSeconds: 60 });
    await until(first.id, ["RUNNING"]);
    const second = await run("exclusive");
    const skipped = await until(second.id, ["SKIPPED", "SUCCEEDED", "FAILED"]);
    expect(skipped).toMatchObject({
      status: "SKIPPED",
      error: { error: "ConcurrencyLimit", cause: '1 execution(s) of "exclusive" running (max 1)' },
    });
    expect(await workflowStatus(second.id)).toBe("SUCCEEDED");
    await api("POST", `/executions/${first.id}/stop`);
  });
});

it("concurrent Prepare steps of a skip job let only one run (job row lock)", async () => {
  // Straight against PostgreSQL: PGlite in the unit tests has a single connection, so it cannot
  // show what happens without the lock.
  const [exclusive] = await db.select().from(schema.jobs).where(eq(schema.jobs.name, "exclusive"));
  const pending = await db
    .insert(schema.executions)
    .values(
      Array.from({ length: 6 }, () => ({
        jobId: exclusive?.id as string,
        trigger: "manual" as const,
        triggeredBy: "e2e",
        status: "PENDING" as const,
      })),
    )
    .returning();
  const states = await Promise.all(
    pending.map((e) =>
      prepareRun(createDb({ driver: "postgres", url: environment.databaseUrl }), {
        executionArn: `arn:e2e:${e.id}`,
        input: { trigger: "manual", executionId: e.id },
      }),
    ),
  );
  expect(states.filter((s) => s.action === "run")).toHaveLength(1);
  expect(states.filter((s) => s.action === "skip")).toHaveLength(5);
  await db
    .update(schema.executions)
    .set({ status: "ABORTED" })
    .where(eq(schema.executions.jobId, exclusive?.id as string));
});

it("schedules created by config apply start the job-runner", async () => {
  const scheduled = await waitFor(
    "a scheduled run of ticking",
    async () =>
      ((await api("GET", "/executions?job=ticking")).body as { items: Execution[] }).items,
    (items) => items.some((e) => e.status === "SUCCEEDED"),
    150_000,
  );
  const done = scheduled.find((e) => e.status === "SUCCEEDED") as Execution;
  expect(done).toMatchObject({
    trigger: "scheduled",
    schedule: "every-minute",
    output: { ok: true, input: { job: "ticking", from: "schedule" } },
  });
  expect(done.scheduledAt).toEqual(expect.any(String));
}, 180_000);

it("the orchestrator records runs that failed before Prepare could record them", async () => {
  const [doomed] = await db.select().from(schema.jobs).where(eq(schema.jobs.name, "doomed"));
  await db
    .update(schema.jobs)
    .set({ deletedAt: new Date() })
    .where(eq(schema.jobs.id, doomed?.id as string));
  const [schedule] = await db.select().from(schema.schedules).limit(1);
  const { executionArn } = await sfn.send(
    new StartExecutionCommand({
      stateMachineArn: environment.env.JOB_RUNNER_ARN,
      name: "doomed-run",
      input: JSON.stringify({
        trigger: "scheduled",
        jobId: doomed?.id,
        scheduleId: schedule?.id,
        scheduledAt: "2026-10-24T00:00:00Z",
      }),
    }),
  );
  const [row] = await waitFor(
    "the orchestrator to record the failure",
    () =>
      db
        .select()
        .from(schema.executions)
        .where(eq(schema.executions.sfnExecutionArn, executionArn as string)),
    (rows) => rows.length > 0,
  );
  expect(row).toMatchObject({ jobId: doomed?.id, status: "FAILED", trigger: "scheduled" });
  expect(row?.error).toMatchObject({
    cause: expect.stringContaining('job \\"doomed\\" has been deleted'),
  });
});

it("the reconciler finishes executions whose status change was missed", async () => {
  const started = await run("quick");
  await until(started.id, ["SUCCEEDED"]);
  // As if the steps and the event never arrived.
  await db
    .update(schema.executions)
    .set({ status: "RUNNING", finishedAt: null, updatedAt: new Date(Date.now() - 3_600_000) })
    .where(eq(schema.executions.id, started.id));

  Object.assign(process.env, environment.env);
  const { handler } = (await import(pathToFileURL(join(bundles.reconciler, "index.mjs")).href)) as {
    handler: () => Promise<{ executions: { finished: { executionId: string }[] } }>;
  };
  const result = await handler();
  expect(result.executions.finished).toContainEqual(
    expect.objectContaining({ executionId: started.id, status: "SUCCEEDED" }),
  );
  const [row] = await db
    .select()
    .from(schema.executions)
    .where(and(eq(schema.executions.id, started.id), eq(schema.executions.status, "SUCCEEDED")));
  expect(row?.finishedAt).toBeInstanceOf(Date);
});

describe("queue", () => {
  it("runs queued executions once a slot frees up", async () => {
    const first = await run("queued", { sleepSeconds: 10 });
    await until(first.id, ["RUNNING"]);
    const second = await run("queued");
    const waiting = await waitFor(
      "the second execution to queue",
      () => execution(second.id),
      (e) => e.queuedAt !== null,
    );
    expect(waiting.status).toBe("PENDING");
    // It polls every QUEUE_POLL_SECONDS (Wait, then Prepare again with the execution's input).
    const done = await waitFor(
      "the queued execution to run",
      () => execution(second.id),
      (e) => e.status === "SUCCEEDED",
      120_000,
    );
    const firstDone = await execution(first.id);
    expect(firstDone.status).toBe("SUCCEEDED");
    expect(Date.parse(done.startedAt as string)).toBeGreaterThanOrEqual(
      Date.parse(firstDone.finishedAt as string),
    );
    expect(done.output).toEqual({ ok: true, input: { job: "queued" } });
  }, 180_000);
});

describe("notifications", () => {
  // Stands in for Slack: the notifier inside MiniStack posts to it through host.docker.internal.
  const received: { text: string }[] = [];
  let server: Server;

  beforeAll(async () => {
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        received.push(JSON.parse(body) as { text: string });
        res.end("ok");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "0.0.0.0", resolve));
    const { port } = server.address() as AddressInfo;
    await new SecretsManagerClient(clientConfig(environment.endpoint)).send(
      new PutSecretValueCommand({
        SecretId: "job-scheduler/slack/local-alerts",
        SecretString: `http://host.docker.internal:${port}/`,
      }),
    );
  });
  afterAll(() => {
    server?.close();
  });

  const message = (what: string, match: (text: string) => boolean) =>
    waitFor(
      what,
      async () => received.find((m) => match(m.text)),
      (m) => m !== undefined,
      90_000,
    );

  it("posts failures to Slack through the queue and the notifier", async () => {
    const started = await run("noisy", { fail: true });
    await until(started.id, ["FAILED"]);
    const posted = await message("the failure message", (t) => t.includes(started.id));
    expect(posted?.text).toMatch(/^:x: Job \*noisy\* FAILED after \d+s\n>/);
    expect(posted?.text).toContain(
      `<http://localhost:5173/executions/${started.id}|Open in the console>`,
    );
  }, 120_000);

  it("posts long running executions from the reconciler", async () => {
    const started = await run("noisy", { sleepSeconds: 60 });
    await until(started.id, ["RUNNING"]);
    await db
      .update(schema.executions)
      .set({ startedAt: new Date(Date.now() - 3_600_000) })
      .where(eq(schema.executions.id, started.id));
    Object.assign(process.env, environment.env);
    const { handler } = (await import(
      pathToFileURL(join(bundles.reconciler, "index.mjs")).href
    )) as {
      handler: () => Promise<{ notifications: { longRunning: { queued: number } } }>;
    };
    expect((await handler()).notifications.longRunning.queued).toBe(1);
    const posted = await message(
      "the long running message",
      (t) => t.startsWith(":snail:") && t.includes(started.id),
    );
    expect(posted?.text).toMatch(/^:snail: Job \*noisy\* has been running for 60m\n/);
    await api("POST", `/executions/${started.id}/stop`);
  }, 120_000);
});
