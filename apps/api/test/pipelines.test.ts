// The pipeline and audit RPCs against real SQL (PGlite) and in-memory AWS ports.
import { toJson } from "@bufbuild/protobuf";
import { type Db, schema } from "@job-jockey/core/db";
import type { ExecutionServiceDeps } from "@job-jockey/core/executions";
import {
  MemoryLogStore,
  MemoryResourceInspector,
  MemoryWorkflowEngine,
} from "@job-jockey/core/testing";
import { createTestDb } from "@job-jockey/core/testing/db";
import {
  ActorType,
  ExecutionStatus,
  GetConfigRevisionResponseSchema,
  NodeStatus,
  ScheduleTargetType,
  TriggerRule,
} from "@job-jockey/proto";
import type { CognitoAccessTokenPayload } from "aws-jwt-verify/jwt-model";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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
};

let db: Db;
let close: () => Promise<void>;
let deps: ExecutionServiceDeps & { engine: MemoryWorkflowEngine };
let app: ReturnType<typeof createApp>;

const node = (id: string, dependsOn: string[] = []) => ({
  id,
  job: id,
  dependsOn,
  triggerRule: "all_success",
  input: {},
});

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
  for (const name of ["extract", "load"]) {
    await db.insert(schema.jobs).values({
      name,
      ownerTeam: "platform",
      runner: "lambda",
      target: { functionArn: `arn:aws:lambda:ap-northeast-1:123456789012:function:${name}` },
      timeoutSec: 600,
      concurrency: { policy: "allow", max: 1 },
    });
  }
  const [pipeline] = await db
    .insert(schema.pipelines)
    .values({
      name: "etl",
      ownerTeam: "platform",
      nodes: [node("extract"), node("load", ["extract"])],
      concurrency: { policy: "allow", max: 1 },
      timeoutSec: 3600,
      manualRun: { overridable: ["input"] },
    })
    .returning();
  await db.insert(schema.schedules).values({
    targetType: "pipeline",
    targetId: pipeline?.id as string,
    name: "nightly",
    expression: "cron(0 2 * * ? *)",
    timezone: "Asia/Tokyo",
    schedulerName: "pipeline.etl.nightly",
  });
});
afterEach(async () => {
  await close();
});

const viewer = () => clientsFor(app, "viewer");
const operator = () => clientsFor(app, "operator");

describe("pipelines", () => {
  it("lists and shows pipelines with their schedules", async () => {
    const { items } = await viewer().pipelines.listPipelines();
    expect(items.map((p) => [p.name, p.schedules.map((s) => s.name)])).toEqual([
      ["etl", ["nightly"]],
    ]);
    expect(items[0]?.nodes.map((n) => [n.id, n.dependsOn, n.triggerRule])).toEqual([
      ["extract", [], TriggerRule.ALL_SUCCESS],
      ["load", ["extract"], TriggerRule.ALL_SUCCESS],
    ]);
    expect((await viewer().pipelines.getPipeline({ name: "etl" })).pipeline?.name).toBe("etl");
    await failure(viewer().pipelines.getPipeline({ name: "nope" }), 404);
    const schedules = await viewer().jobs.listSchedules({
      targetType: ScheduleTargetType.PIPELINE,
    });
    expect(schedules.items.map((s) => s.target)).toEqual(["etl"]);
  });
});

describe("pipeline runs", () => {
  it("starts a run for operators, with allowed overrides and Idempotency-Key", async () => {
    await failure(viewer().pipelines.runPipeline({ name: "etl" }), 403);
    await failure(operator().pipelines.runPipeline({ name: "nope" }), 404);
    await failure(operator().pipelines.runPipeline({ name: "etl", timeoutSeconds: 60 }), 400);
    const unknownField = await app.request("/api/v1/pipelines/etl/runs", {
      method: "POST",
      headers: { authorization: "Bearer operator", "content-type": "application/json" },
      body: '{"other":1}',
    });
    expect(unknownField.status).toBe(400);

    const headers = { "idempotency-key": "k1" };
    const { run } = await operator().pipelines.runPipeline(
      { name: "etl", input: { day: "x" } },
      { headers },
    );
    expect(run).toMatchObject({
      status: ExecutionStatus.RUNNING,
      triggeredBy: "user:google_alice",
      input: { day: "x" },
    });
    expect(run?.nodes.map((n) => [n.node?.id, n.status])).toEqual([
      ["extract", NodeStatus.RUNNING],
      ["load", NodeStatus.PENDING],
    ]);
    const again = await operator().pipelines.runPipeline(
      { name: "etl", input: { day: "x" } },
      { headers },
    );
    expect(again.run?.id).toBe(run?.id);
    expect(deps.engine.executions.size).toBe(1);
  });

  it("lists, shows and stops runs", async () => {
    const id = (await operator().pipelines.runPipeline({ name: "etl" })).run?.id ?? "";
    const page = await viewer().pipelines.listPipelineRuns({ pipeline: "etl", limit: 1 });
    expect(page.items.map((r) => r.id)).toEqual([id]);
    expect(page.items[0]?.nodes).toEqual([]);
    expect(page.nextCursor).toBeUndefined();
    const done = await app.request("/api/v1/pipeline-runs?status=DONE", {
      headers: { authorization: "Bearer viewer" },
    });
    expect(done.status).toBe(400);

    const shown = await viewer().pipelines.getPipelineRun({ id });
    expect(shown.run?.nodes.map((n) => n.node?.id)).toEqual(["extract", "load"]);
    await failure(viewer().pipelines.getPipelineRun({ id: crypto.randomUUID() }), 404);
    // Missing ids from before the retention period were archived.
    const archived = await failure(
      viewer().pipelines.getPipelineRun({ id: uuidV7(new Date("2020-01-01")) }),
      410,
    );
    expect(archived.message).toMatch(
      /^pipeline run \S+ was archived: it finished more than 180 days ago$/,
    );
    await failure(viewer().pipelines.getPipelineRun({ id: uuidV7(new Date()) }), 404);

    await failure(viewer().pipelines.stopPipelineRun({ id }), 403);
    const stopped = await operator().pipelines.stopPipelineRun({ id });
    expect(stopped.run?.status).toBe(ExecutionStatus.ABORTED);
    await failure(operator().pipelines.stopPipelineRun({ id }), 409);
    await failure(operator().pipelines.stopPipelineRun({ id: crypto.randomUUID() }), 404);
  });

  it("retries a failed run from its failed nodes, for operators", async () => {
    const id = (await operator().pipelines.runPipeline({ name: "etl" })).run?.id ?? "";
    await failure(operator().pipelines.retryPipelineRun({ id }), 409);
    await operator().pipelines.stopPipelineRun({ id });
    await failure(viewer().pipelines.retryPipelineRun({ id }), 403);
    const headers = { "idempotency-key": "r1" };
    const { run } = await operator().pipelines.retryPipelineRun({ id }, { headers });
    expect(run).toMatchObject({ retryOf: id, status: ExecutionStatus.RUNNING });
    const again = await operator().pipelines.retryPipelineRun({ id }, { headers });
    expect(again.run?.id).toBe(run?.id);
    await failure(operator().pipelines.retryPipelineRun({ id: crypto.randomUUID() }), 404);
  });
});

describe("audit", () => {
  it("lists audit logs and config revisions to readers", async () => {
    await operator().pipelines.runPipeline({ name: "etl" });
    const logs = await viewer().audit.listAuditLogs({ action: "pipeline_run.start" });
    expect(logs.items.map((e) => [e.actor, e.actorType])).toEqual([
      ["user:google_alice", ActorType.USER],
    ]);
    expect(logs.items[0]?.detail).toBeDefined();
    await failure(viewer().audit.listAuditLogs({ cursor: "nope" }), 400);

    const [revision] = await db
      .insert(schema.configRevisions)
      .values({
        gitSha: "abc",
        appliedBy: "deploy",
        diff: {
          changes: [
            {
              kind: "job",
              name: "ingest",
              action: "update",
              fields: [{ field: "timeoutSeconds", before: 60, after: 120 }],
            },
          ],
        },
      })
      .returning();
    const revisions = await viewer().audit.listConfigRevisions();
    expect(revisions.items.map((r) => r.gitSha)).toEqual(["abc"]);
    const shown = await viewer().audit.getConfigRevision({ id: revision?.id ?? "" });
    expect(toJson(GetConfigRevisionResponseSchema, shown)).toMatchObject({
      revision: {
        gitSha: "abc",
        changes: [
          {
            kind: "KIND_JOB",
            name: "ingest",
            action: "ACTION_UPDATE",
            fields: [{ field: "timeoutSeconds", before: 60, after: 120 }],
          },
        ],
      },
    });
    await failure(viewer().audit.getConfigRevision({ id: crypto.randomUUID() }), 404);
  });
});
