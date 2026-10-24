// Pipelines end to end, as in an AWS environment: the API starts a run, whose nodes run on the
// job-runner state machine in MiniStack; their Execution Status Change events reach the
// orchestrator bundle, which starts the downstream nodes from inside MiniStack. EventBridge
// Scheduler invokes the pipeline-starter bundle for pipeline schedules.
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DescribeExecutionCommand, SFNClient } from "@aws-sdk/client-sfn";
import { createApp } from "@job-scheduler/api/app";
import { executionServiceFromEnv } from "@job-scheduler/core/aws";
import { createDb, type Db, schema } from "@job-scheduler/core/db";
import { advanceRun, startManualPipelineRun } from "@job-scheduler/core/pipelines";
import { MemoryWorkflowEngine } from "@job-scheduler/core/testing";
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

type Node = { id: string; status: string; executionId: string | null };
type Run = {
  id: string;
  status: string;
  trigger: string;
  schedule: string | null;
  error: { error: string; cause: string | null } | null;
  nodes: Node[];
};
type Execution = { id: string; status: string; output: unknown; input: unknown };

const ACCOUNT = "000000000000";
const job = (name: string, input = `{ job: ${name} }`) => `apiVersion: job-scheduler/v1
kind: Job
metadata:
  name: ${name}
  ownerTeam: e2e
spec:
  runner: lambda
  target:
    functionArn: arn:aws:lambda:ap-northeast-1:\${AWS_ACCOUNT_ID}:function:sample-job
  input: ${input}
`;
const pipeline = (name: string, spec: string) => `apiVersion: job-scheduler/v1
kind: Pipeline
metadata:
  name: ${name}
  ownerTeam: e2e
spec:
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
  "jobs/extract.yaml": job("extract"),
  "jobs/load.yaml": job("load"),
  "jobs/alert.yaml": job("alert"),
  // Fails until its definition is fixed (see the retry test).
  "jobs/flaky.yaml": job("flaky", "{ job: flaky, fail: true }"),
  "pipelines/retryable.yaml": pipeline(
    "retryable",
    `  nodes:
    - id: extract
      job: extract
    - id: load
      job: flaky
      dependsOn: [extract]
`,
  ),
  // Two extracts fan in to load; alert runs only when load fails.
  "pipelines/etl.yaml": pipeline(
    "etl",
    `  nodes:
    - id: extract-orders
      job: extract
      input: { source: orders }
    - id: extract-customers
      job: extract
      input: { source: customers }
    - id: load
      job: load
      dependsOn: [extract-orders, extract-customers]
    - id: alert
      job: alert
      dependsOn: [load]
      triggerRule: one_failed
`,
  ),
  "pipelines/fragile.yaml": pipeline(
    "fragile",
    `  nodes:
    - id: extract
      job: extract
      input: { fail: true }
    - id: load
      job: load
      dependsOn: [extract]
    - id: alert
      job: alert
      dependsOn: [load]
      triggerRule: one_failed
`,
  ),
  "pipelines/ticking.yaml": pipeline(
    "ticking",
    `  nodes:
    - id: extract
      job: extract
  schedules:
    - name: every-minute
      rate: 1 minute
      input: { from: schedule }
`,
  ),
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
const runPipeline = async (name: string, input: object = {}) => {
  const res = await api("POST", `/pipelines/${name}/runs`, { input });
  expect(res.status).toBe(202);
  return res.body as Run;
};
const pipelineRun = async (id: string) => (await api("GET", `/pipeline-runs/${id}`)).body as Run;
const execution = async (id: string) => (await api("GET", `/executions/${id}`)).body as Execution;

async function waitFor<T>(
  what: string,
  get: () => Promise<T>,
  done: (v: T) => boolean,
  ms = 90_000,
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
const FINAL = ["SUCCEEDED", "FAILED", "TIMED_OUT", "ABORTED", "SKIPPED"];
const finished = (id: string) =>
  waitFor(
    `pipeline run ${id} to finish`,
    () => pipelineRun(id),
    (r) => FINAL.includes(r.status),
  );
const statuses = (run: Run) => Object.fromEntries(run.nodes.map((n) => [n.id, n.status]));
const workflowStatus = async (executionId: string) =>
  (
    await sfn.send(
      new DescribeExecutionCommand({
        executionArn: `${environment.env.JOB_RUNNER_ARN?.replace(":stateMachine:", ":execution:")}:${executionId}`,
      }),
    )
  ).status;

describe("manual pipeline runs", () => {
  it("run the nodes in dependency order, fanning in, with each node's input", async () => {
    const started = await runPipeline("etl", { day: "2026-10-23" });
    expect(statuses(started)).toEqual({
      "extract-orders": "RUNNING",
      "extract-customers": "RUNNING",
      load: "PENDING",
      alert: "PENDING",
    });
    const done = await finished(started.id);
    expect(done.status).toBe("SUCCEEDED");
    expect(statuses(done)).toEqual({
      "extract-orders": "SUCCEEDED",
      "extract-customers": "SUCCEEDED",
      load: "SUCCEEDED",
      alert: "SKIPPED",
    });

    const byId = Object.fromEntries(done.nodes.map((n) => [n.id, n]));
    const orders = await execution(byId["extract-orders"]?.executionId as string);
    expect(orders.output).toEqual({
      ok: true,
      input: { job: "extract", source: "orders", day: "2026-10-23" },
    });
    const load = (
      await db
        .select()
        .from(schema.executions)
        .where(eq(schema.executions.id, byId.load?.executionId as string))
    )[0];
    const upstream = await db
      .select()
      .from(schema.executions)
      .where(eq(schema.executions.pipelineRunId, started.id));
    // The fan-in started after both upstream nodes finished, and only once.
    expect(upstream.filter((e) => e.nodeId === "load")).toHaveLength(1);
    const loadStartedAt = (load as { startedAt: Date }).startedAt.getTime();
    for (const e of upstream.filter((u) => u.nodeId?.startsWith("extract"))) {
      expect((e.finishedAt as Date).getTime()).toBeLessThanOrEqual(loadStartedAt);
    }
    expect(load).toMatchObject({ trigger: "pipeline", triggeredBy: "user:e2e_operator" });
  });

  it("fail downstream nodes, run one_failed nodes, and fail the run", async () => {
    const started = await runPipeline("fragile");
    const done = await finished(started.id);
    expect(done).toMatchObject({
      status: "FAILED",
      error: { error: "Pipeline.NodeFailed", cause: "failed nodes: extract" },
    });
    expect(statuses(done)).toEqual({
      extract: "FAILED",
      load: "UPSTREAM_FAILED",
      alert: "SUCCEEDED",
    });
  });

  it("can be stopped: running nodes are stopped and pending nodes never run", async () => {
    const started = await runPipeline("etl", { sleepSeconds: 60 });
    const orders = started.nodes.find((n) => n.id === "extract-orders") as Node;
    await waitFor(
      "extract-orders to run",
      () => execution(orders.executionId as string),
      (e) => e.status === "RUNNING",
    );
    const stopped = await api("POST", `/pipeline-runs/${started.id}/stop`);
    expect(stopped.status).toBe(202);
    expect(stopped.body).toMatchObject({
      status: "ABORTED",
      error: { error: "Pipeline.Stopped", cause: "stopped by user:e2e_operator" },
    });
    expect(statuses(stopped.body as Run)).toEqual({
      "extract-orders": "ABORTED",
      "extract-customers": "ABORTED",
      load: "ABORTED",
      alert: "ABORTED",
    });
    expect(await workflowStatus(orders.executionId as string)).toBe("ABORTED");
    expect((await api("POST", `/pipeline-runs/${started.id}/stop`)).status).toBe(409);
    // The orchestrator's events for the stopped nodes start nothing.
    await new Promise((r) => setTimeout(r, 3000));
    const rows = await db
      .select()
      .from(schema.executions)
      .where(eq(schema.executions.pipelineRunId, started.id));
    expect(rows.map((r) => r.nodeId).sort()).toEqual(["extract-customers", "extract-orders"]);
  });
});

it("concurrent advances start a fan-in node once (pipeline run row lock)", async () => {
  // Straight against PostgreSQL: PGlite in the unit tests has a single connection, so it cannot
  // show what happens without the lock. Nothing runs on Step Functions here.
  const engine = new MemoryWorkflowEngine();
  const run = await startManualPipelineRun(
    { db, engine },
    {
      pipelineName: "etl",
      override: {},
      actor: { type: "client", id: "e2e", name: "e2e" },
    },
  );
  await db
    .update(schema.executions)
    .set({ status: "SUCCEEDED" })
    .where(eq(schema.executions.pipelineRunId, run.id));
  const results = await Promise.all(
    Array.from({ length: 6 }, () =>
      advanceRun(createDb({ driver: "postgres", url: environment.databaseUrl }), run.id),
    ),
  );
  // Each advance hands back the one load execution to start (none of them starts it here).
  expect(new Set(results.flatMap((r) => r.toStart)).size).toBe(1);
  const loads = await db
    .select()
    .from(schema.executions)
    .where(and(eq(schema.executions.pipelineRunId, run.id), eq(schema.executions.nodeId, "load")));
  expect(loads).toHaveLength(1);
});

it("schedules created by config apply start runs through the pipeline-starter", async () => {
  const [ticking] = await db
    .select()
    .from(schema.pipelines)
    .where(eq(schema.pipelines.name, "ticking"));
  const runs = await waitFor(
    "a scheduled run of ticking",
    async () =>
      (
        (await api("GET", "/pipeline-runs?pipeline=ticking")).body as {
          items: Run[];
        }
      ).items,
    (items) => items.some((r) => r.status === "SUCCEEDED"),
    150_000,
  );
  const done = await pipelineRun((runs.find((r) => r.status === "SUCCEEDED") as Run).id);
  expect(done).toMatchObject({ trigger: "scheduled", schedule: "every-minute" });
  const extract = await execution(done.nodes[0]?.executionId as string);
  expect(extract.output).toEqual({ ok: true, input: { job: "extract", from: "schedule" } });
  expect(ticking?.name).toBe("ticking");
}, 180_000);

it("the reconciler times out runs that ran too long, stopping their nodes", async () => {
  const started = await runPipeline("etl", { sleepSeconds: 60 });
  const orders = started.nodes.find((n) => n.id === "extract-orders") as Node;
  await waitFor(
    "extract-orders to run",
    () => execution(orders.executionId as string),
    (e) => e.status === "RUNNING",
  );
  // As if it had started long ago.
  await db
    .update(schema.pipelineRuns)
    .set({ startedAt: new Date(Date.now() - 2 * 86_400_000) })
    .where(eq(schema.pipelineRuns.id, started.id));

  Object.assign(process.env, environment.env);
  const { handler } = (await import(pathToFileURL(join(bundles.reconciler, "index.mjs")).href)) as {
    handler: () => Promise<{ pipelineRuns: { finished: { pipelineRunId: string }[] } }>;
  };
  const result = await handler();
  expect(result.pipelineRuns.finished).toContainEqual({
    pipelineRunId: started.id,
    status: "TIMED_OUT",
  });
  const done = await pipelineRun(started.id);
  expect(done).toMatchObject({
    status: "TIMED_OUT",
    error: {
      error: "Pipeline.Timeout",
      cause: "the run did not finish within timeoutSeconds (86400)",
    },
  });
  expect(statuses(done)).toMatchObject({ "extract-orders": "ABORTED", load: "ABORTED" });
  expect(await workflowStatus(orders.executionId as string)).toBe("ABORTED");
});

it("retries a failed run from its failed nodes, keeping what succeeded", async () => {
  const failed = await finished((await runPipeline("retryable")).id);
  expect(statuses(failed)).toEqual({ extract: "SUCCEEDED", load: "FAILED" });

  // The job is fixed in the config; the retry runs only the node that failed.
  await applyLocalConfig(environment.env, {
    ...files,
    "jobs/flaky.yaml": job("flaky", "{ job: flaky }"),
  });
  const res = await api("POST", `/pipeline-runs/${failed.id}/retry`);
  expect(res.status).toBe(202);
  const retried = res.body as Run & { retryOf: string };
  expect(retried.retryOf).toBe(failed.id);
  const done = await finished(retried.id);
  expect(done.status).toBe("SUCCEEDED");
  const byId = (run: Run) => Object.fromEntries(run.nodes.map((n) => [n.id, n.executionId]));
  expect(byId(done).extract).toBe(byId(failed).extract);
  expect(byId(done).load).not.toBe(byId(failed).load);
  expect((await api("POST", `/pipeline-runs/${done.id}/retry`)).status).toBe(409);
});
