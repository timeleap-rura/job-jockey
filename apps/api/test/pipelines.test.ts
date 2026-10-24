// The pipeline routes against real SQL (PGlite) and in-memory AWS ports.
import { type Db, schema } from "@job-scheduler/core/db";
import type { ExecutionServiceDeps } from "@job-scheduler/core/executions";
import {
  MemoryLogStore,
  MemoryResourceInspector,
  MemoryWorkflowEngine,
} from "@job-scheduler/core/testing";
import { createTestDb } from "@job-scheduler/core/testing/db";
import type { CognitoAccessTokenPayload } from "aws-jwt-verify/jwt-model";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.ts";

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

const request = (method: string, path: string, token: string, body?: unknown, headers = {}) =>
  app.request(`/api/v1${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const get = (path: string, token = "viewer") => request("GET", path, token);
const post = (path: string, token: string, body?: unknown, headers = {}) =>
  request("POST", path, token, body, headers);

type Run = { id: string; status: string; nodes: { id: string; status: string }[] };

describe("pipelines", () => {
  it("lists and shows pipelines with their schedules", async () => {
    const { items } = (await (await get("/pipelines")).json()) as {
      items: { name: string; schedules: { name: string }[] }[];
    };
    expect(items.map((p) => [p.name, p.schedules.map((s) => s.name)])).toEqual([
      ["etl", ["nightly"]],
    ]);
    expect(((await (await get("/pipelines/etl")).json()) as { name: string }).name).toBe("etl");
    expect((await get("/pipelines/nope")).status).toBe(404);
    const schedules = (await (await get("/schedules?targetType=pipeline")).json()) as {
      items: { target: string }[];
    };
    expect(schedules.items.map((s) => s.target)).toEqual(["etl"]);
  });
});

describe("pipeline runs", () => {
  it("starts a run for operators, with allowed overrides and Idempotency-Key", async () => {
    expect((await post("/pipelines/etl/runs", "viewer")).status).toBe(403);
    expect((await post("/pipelines/nope/runs", "operator")).status).toBe(404);
    expect((await post("/pipelines/etl/runs", "operator", { timeoutSeconds: 60 })).status).toBe(
      400,
    );
    expect((await post("/pipelines/etl/runs", "operator", { other: 1 })).status).toBe(400);

    const headers = { "idempotency-key": "k1" };
    const res = await post("/pipelines/etl/runs", "operator", { input: { day: "x" } }, headers);
    expect(res.status).toBe(202);
    const run = (await res.json()) as Run & { triggeredBy: string; input: unknown };
    expect(run).toMatchObject({
      status: "RUNNING",
      triggeredBy: "user:google_alice",
      input: { day: "x" },
      nodes: [
        { id: "extract", status: "RUNNING" },
        { id: "load", status: "PENDING" },
      ],
    });
    const again = await post("/pipelines/etl/runs", "operator", { input: { day: "x" } }, headers);
    expect(((await again.json()) as Run).id).toBe(run.id);
    expect(deps.engine.executions.size).toBe(1);
  });

  it("lists, shows and stops runs", async () => {
    const started = (await (await post("/pipelines/etl/runs", "operator")).json()) as Run;
    const page = (await (await get("/pipeline-runs?pipeline=etl&limit=1")).json()) as {
      items: { id: string; nodes?: unknown }[];
      nextCursor: string | null;
    };
    expect(page.items.map((r) => r.id)).toEqual([started.id]);
    expect(page.items[0]?.nodes).toBeUndefined();
    expect(page.nextCursor).toBeNull();
    expect((await get("/pipeline-runs?status=DONE")).status).toBe(400);

    const shown = (await (await get(`/pipeline-runs/${started.id}`)).json()) as Run;
    expect(shown.nodes.map((n) => n.id)).toEqual(["extract", "load"]);
    expect((await get(`/pipeline-runs/${crypto.randomUUID()}`)).status).toBe(404);

    expect((await post(`/pipeline-runs/${started.id}/stop`, "viewer")).status).toBe(403);
    const stopped = await post(`/pipeline-runs/${started.id}/stop`, "operator");
    expect(stopped.status).toBe(202);
    expect(((await stopped.json()) as Run).status).toBe("ABORTED");
    const again = await post(`/pipeline-runs/${started.id}/stop`, "operator");
    expect(again.status).toBe(409);
    expect((await post(`/pipeline-runs/${crypto.randomUUID()}/stop`, "operator")).status).toBe(404);
  });

  it("retries a failed run from its failed nodes, for operators", async () => {
    const started = (await (await post("/pipelines/etl/runs", "operator")).json()) as Run;
    expect((await post(`/pipeline-runs/${started.id}/retry`, "operator")).status).toBe(409);
    await post(`/pipeline-runs/${started.id}/stop`, "operator");
    expect((await post(`/pipeline-runs/${started.id}/retry`, "viewer")).status).toBe(403);
    const headers = { "idempotency-key": "r1" };
    const res = await post(`/pipeline-runs/${started.id}/retry`, "operator", undefined, headers);
    expect(res.status).toBe(202);
    const retried = (await res.json()) as Run & { retryOf: string };
    expect(retried).toMatchObject({ retryOf: started.id, status: "RUNNING" });
    const again = await post(`/pipeline-runs/${started.id}/retry`, "operator", undefined, headers);
    expect(((await again.json()) as Run).id).toBe(retried.id);
    expect((await post(`/pipeline-runs/${crypto.randomUUID()}/retry`, "operator")).status).toBe(
      404,
    );
  });
});

describe("audit", () => {
  it("lists audit logs and config revisions to readers", async () => {
    await post("/pipelines/etl/runs", "operator");
    const logs = (await (await get("/audit-logs?action=pipeline_run.start")).json()) as {
      items: { actor: string }[];
    };
    expect(logs.items.map((e) => e.actor)).toEqual(["user:google_alice"]);
    expect((await get("/audit-logs?cursor=nope")).status).toBe(400);

    const [revision] = await db
      .insert(schema.configRevisions)
      .values({ gitSha: "abc", appliedBy: "deploy", diff: { changes: [] } })
      .returning();
    const revisions = (await (await get("/config/revisions")).json()) as {
      items: { gitSha: string }[];
    };
    expect(revisions.items.map((r) => r.gitSha)).toEqual(["abc"]);
    expect(
      ((await (await get(`/config/revisions/${revision?.id}`)).json()) as { gitSha: string })
        .gitSha,
    ).toBe("abc");
    expect((await get(`/config/revisions/${crypto.randomUUID()}`)).status).toBe(404);
  });
});
