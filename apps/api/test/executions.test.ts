// The job and execution RPCs against real SQL (PGlite) and in-memory AWS ports.
import { timestampFromDate, timestampFromMs, timestampMs } from "@bufbuild/protobuf/wkt";
import { type Db, schema } from "@job-jockey/core/db";
import type { ExecutionServiceDeps } from "@job-jockey/core/executions";
import { traceIdOf } from "@job-jockey/core/telemetry";
import {
  MemoryLogStore,
  MemoryResourceInspector,
  MemoryWorkflowEngine,
} from "@job-jockey/core/testing";
import { createTestDb } from "@job-jockey/core/testing/db";
import { recordedSpans } from "@job-jockey/core/testing/telemetry";
import { ExecutionStatus, OverridableField, ScheduleTargetType, Trigger } from "@job-jockey/proto";
import type { CognitoAccessTokenPayload } from "aws-jwt-verify/jwt-model";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.ts";
import { clientsFor, failure, uuidV7 } from "./support.ts";

const claims = (extra: object) =>
  ({
    sub: "sub-1",
    client_id: "spa",
    token_use: "access",
    ...extra,
  }) as unknown as CognitoAccessTokenPayload;

const tokens: Record<string, CognitoAccessTokenPayload> = {
  operator: claims({ username: "google_alice", roles: ["operator"] }),
  viewer: claims({ username: "google_bob", roles: ["viewer"] }),
  m2m: claims({ client_id: "ci", scope: "job-jockey/read job-jockey/execute" }),
};

let db: Db;
let close: () => Promise<void>;
let deps: ExecutionServiceDeps & { engine: MemoryWorkflowEngine; logs: MemoryLogStore };
let app: ReturnType<typeof createApp>;

beforeEach(async () => {
  ({ db, close } = await createTestDb());
  deps = {
    db,
    engine: new MemoryWorkflowEngine(),
    logs: new MemoryLogStore(),
    inspector: new MemoryResourceInspector(),
  };
  app = createApp({
    verifier: {
      verify: async (token) => {
        const c = tokens[token];
        if (!c) throw new Error("invalid");
        return c;
      },
    },
    executions: () => deps,
    schedules: () => {
      throw new Error("not used");
    },
    executionRetentionDays: 180,
  });
  const [job] = await db
    .insert(schema.jobs)
    .values({
      name: "ingest",
      ownerTeam: "platform",
      runner: "lambda",
      target: { functionArn: "arn:aws:lambda:ap-northeast-1:123456789012:function:ingest" },
      timeoutSec: 600,
      retry: { maxAttempts: 0, intervalSeconds: 30, backoffRate: 2 },
      concurrency: { policy: "allow", max: 1 },
      manualRun: { overridable: ["input"] },
    })
    .returning();
  await db.insert(schema.schedules).values({
    targetType: "job",
    targetId: job?.id as string,
    name: "hourly",
    description: "Keeps ingest fresh",
    expression: "rate(1 hour)",
    timezone: "UTC",
    schedulerName: "job.ingest.hourly",
  });
});
afterEach(async () => {
  await close();
});

const viewer = () => clientsFor(app, "viewer");
const operator = () => clientsFor(app, "operator");
const m2m = () => clientsFor(app, "m2m");

// The JSON form, as curl sees it.
const getJson = async (path: string) =>
  app.request(`/api/v1${path}`, { headers: { authorization: "Bearer viewer" } });

describe("jobs and schedules", () => {
  it("lists and shows jobs to readers", async () => {
    const { items } = await viewer().jobs.listJobs();
    expect(items.map((j) => j.name)).toEqual(["ingest"]);
    expect(items[0]?.schedules).toHaveLength(1);
    expect(items[0]?.target).toEqual({
      case: "lambda",
      value: expect.objectContaining({
        functionArn: "arn:aws:lambda:ap-northeast-1:123456789012:function:ingest",
      }),
    });
    expect(items[0]?.manualRun?.overridable).toEqual([OverridableField.INPUT]);

    expect((await viewer().jobs.getJob({ name: "ingest" })).job?.name).toBe("ingest");
    const missing = await failure(viewer().jobs.getJob({ name: "nope" }), 404);
    expect(missing.message).toBe('job "nope" does not exist');
  });

  it("lists schedules with filters", async () => {
    const res = await viewer().jobs.listSchedules({
      targetType: ScheduleTargetType.JOB,
      target: "ingest",
    });
    expect(res.items.map((s) => [s.name, s.description])).toEqual([
      ["hourly", "Keeps ingest fresh"],
    ]);
    const invalid = await getJson("/schedules?targetType=other");
    expect(invalid.status).toBe(400);
    expect(((await invalid.json()) as { message: string }).message).toContain("ScheduleTargetType");
  });

  it("answers curl in the JSON form", async () => {
    const res = await getJson("/jobs/ingest");
    expect(res.headers.get("content-type")).toBe("application/json");
    expect(await res.json()).toMatchObject({
      job: {
        name: "ingest",
        // A oneof is written as the field that is set.
        lambda: { functionArn: expect.any(String) },
        concurrency: { policy: "CONCURRENCY_POLICY_ALLOW", max: 1 },
        schedules: [{ name: "hourly", targetType: "SCHEDULE_TARGET_TYPE_JOB" }],
      },
    });
  });
});

describe("manual runs", () => {
  it("traces the request, linked to the execution it started", async () => {
    const spans = recordedSpans();
    spans.reset();
    const { execution } = await operator().executions.runJob({ name: "ingest" });
    const request = spans.getFinishedSpans().find((s) => s.name.startsWith("POST "));
    expect(request).toMatchObject({
      name: "POST /jobs/{name}/runs",
      attributes: {
        "rpc.method": "jobjockey.v1.ExecutionService/RunJob",
        "http.response.status_code": 202,
      },
    });
    expect(request?.links.map((l) => l.context.traceId)).toEqual([
      traceIdOf({ id: execution?.id as string, pipelineRunId: null }),
    ]);
  });

  it("starts a run with overrides for operators and M2M clients with execute", async () => {
    const { execution } = await operator().executions.runJob({
      name: "ingest",
      input: { day: "2026-10-23" },
    });
    expect(execution).toMatchObject({
      status: ExecutionStatus.PENDING,
      trigger: Trigger.MANUAL,
      triggeredBy: "user:google_alice",
      override: { input: { day: "2026-10-23" } },
    });
    expect(execution?.createdAt).toBeDefined();
    // The trace of a job run alone is computed from the execution's id (docs/design.md §2.11).
    expect(execution?.traceId).toBe(
      traceIdOf({ id: execution?.id as string, pipelineRunId: null }),
    );
    expect(deps.engine.executions.has(deps.engine.executionArnFor(execution?.id ?? ""))).toBe(true);

    const byClient = await m2m().executions.runJob({ name: "ingest" });
    expect(byClient.execution).toMatchObject({ triggeredBy: "client:ci" });
    expect(byClient.execution?.override).toBeUndefined();
  });

  it("forbids viewers, and rejects unknown jobs, invalid bodies and disallowed overrides", async () => {
    await failure(viewer().executions.runJob({ name: "ingest" }), 403);
    await failure(operator().executions.runJob({ name: "nope" }), 404);
    const unknownField = await app.request("/api/v1/jobs/ingest/runs", {
      method: "POST",
      headers: { authorization: "Bearer operator", "content-type": "application/json" },
      body: '{"unknown":1}',
    });
    expect(unknownField.status).toBe(400);
    await failure(operator().executions.runJob({ name: "ingest", timeoutSeconds: 0 }), 400);
    const notAllowed = await failure(
      operator().executions.runJob({ name: "ingest", timeoutSeconds: 60 }),
      400,
    );
    expect(notAllowed.message).toContain("does not allow overriding timeoutSeconds");
  });

  it("returns the same execution for a repeated Idempotency-Key", async () => {
    const headers = { "idempotency-key": "k1" };
    const first = await operator().executions.runJob({ name: "ingest" }, { headers });
    const again = await operator().executions.runJob({ name: "ingest" }, { headers });
    expect(again.execution?.id).toBe(first.execution?.id);
    expect(deps.engine.executions.size).toBe(1);
    await failure(
      operator().executions.runJob({ name: "ingest", input: { x: 1 } }, { headers }),
      400,
    );
    const tooLong = await failure(
      operator().executions.runJob(
        { name: "ingest" },
        { headers: { "idempotency-key": "k".repeat(256) } },
      ),
      400,
    );
    expect(tooLong.message).toBe("Idempotency-Key must be 1 to 255 characters");
  });

  it("reports 503 when the run cannot be started", async () => {
    deps.engine.failNextStart = new Error("throttled");
    const err = await failure(operator().executions.runJob({ name: "ingest" }), 503);
    expect(err.message).toBe("could not start the job: throttled");
  });
});

describe("executions", () => {
  const start = async () => {
    const { execution } = await operator().executions.runJob({ name: "ingest" });
    return execution?.id ?? "";
  };

  it("lists, filters and pages executions", async () => {
    const a = await start();
    const b = await start();
    const page = await viewer().executions.listExecutions({ job: "ingest", limit: 1 });
    expect(page.items.map((e) => e.id)).toEqual([b]);
    const next = await viewer().executions.listExecutions({ cursor: page.nextCursor });
    expect(next.items.map((e) => e.id)).toEqual([a]);
    expect(next.nextCursor).toBeUndefined();

    const filtered = await viewer().executions.listExecutions({
      status: ExecutionStatus.RUNNING,
      from: timestampFromDate(new Date("2000-01-01T00:00:00Z")),
      to: timestampFromDate(new Date("2100-01-01T00:00:00Z")),
    });
    expect(filtered.items).toEqual([]);
    const pending = await viewer().executions.listExecutions({ status: ExecutionStatus.PENDING });
    expect(pending.items).toHaveLength(2);
    expect((await getJson("/executions?status=DONE")).status).toBe(400);
    await failure(viewer().executions.listExecutions({ cursor: "not-a-uuid" }), 400);
    await failure(viewer().executions.listExecutions({ limit: 1000 }), 400);
  });

  it("shows one execution", async () => {
    const id = await start();
    expect((await viewer().executions.getExecution({ id })).execution?.id).toBe(id);
    await failure(viewer().executions.getExecution({ id: crypto.randomUUID() }), 404);
    // Missing ids from before the retention period were archived.
    const archived = await failure(
      viewer().executions.getExecution({ id: uuidV7(new Date("2020-01-01")) }),
      410,
    );
    expect(archived.message).toMatch(
      /^execution \S+ was archived: it finished more than 180 days ago$/,
    );
    await failure(viewer().executions.getExecution({ id: uuidV7(new Date()) }), 404);
    await failure(viewer().executions.getExecution({ id: "abc" }), 400);
  });

  it("stops a running execution, and conflicts when it has finished", async () => {
    const id = await start();
    await failure(viewer().executions.stopExecution({ id }), 403);
    const stopped = await m2m().executions.stopExecution({ id });
    expect(stopped.execution?.status).toBe(ExecutionStatus.ABORTED);
    const again = await failure(operator().executions.stopExecution({ id }), 409);
    expect(again.message).toBe("execution is already ABORTED");
  });

  it("returns logs, and rejects invalid tokens", async () => {
    const id = await start();
    await db
      .update(schema.executions)
      .set({
        status: "SUCCEEDED",
        startedAt: new Date(1_000_000),
        finishedAt: new Date(2_000_000),
        jobSnapshot: {
          jobName: "ingest",
          runner: "lambda",
          target: {},
          input: {},
          timeoutSeconds: 1,
          retry: {},
          logGroup: "/aws/lambda/ingest",
        },
      })
      .where(eq(schema.executions.id, id));
    deps.logs.add("/aws/lambda/ingest", { timestamp: 1_500_000, message: "hello", stream: "s" });

    const logs = await viewer().executions.getExecutionLogs({ id, since: timestampFromMs(0) });
    expect(
      logs.events.map((e) => [e.timestamp && Number(timestampMs(e.timestamp)), e.message]),
    ).toEqual([[1_500_000, "hello"]]);
    expect(logs.nextToken).toBeUndefined();
    expect(logs.running).toBe(false);
    const succeeded = await viewer().executions.getExecution({ id });
    expect(succeeded.execution?.finishedAt).toEqual(timestampFromMs(2_000_000));
    await failure(viewer().executions.getExecutionLogs({ id, nextToken: "bad" }), 400);
    await failure(viewer().executions.getExecutionLogs({ id: crypto.randomUUID() }), 404);
  });
});

it("hides unexpected errors from the services", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  deps.db = {
    select: () => {
      throw new Error("db down");
    },
  } as unknown as Db;
  const err = await failure(viewer().jobs.listJobs(), 500);
  expect(err.message).toBe("internal server error");
});
