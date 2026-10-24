// The job and execution routes against real SQL (PGlite) and in-memory AWS ports.
import { type Db, schema } from "@job-scheduler/core/db";
import type { ExecutionServiceDeps } from "@job-scheduler/core/executions";
import {
  MemoryLogStore,
  MemoryResourceInspector,
  MemoryWorkflowEngine,
} from "@job-scheduler/core/testing";
import { createTestDb } from "@job-scheduler/core/testing/db";
import type { CognitoAccessTokenPayload } from "aws-jwt-verify/jwt-model";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
  m2m: claims({ client_id: "ci", scope: "job-scheduler/read job-scheduler/execute" }),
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
    expression: "rate(1 hour)",
    timezone: "UTC",
    schedulerName: "job.ingest.hourly",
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

type Execution = { id: string; status: string; triggeredBy: string; override: unknown };

describe("jobs and schedules", () => {
  it("lists and shows jobs to readers", async () => {
    const list = await get("/jobs");
    expect(list.status).toBe(200);
    const { items } = (await list.json()) as { items: { name: string; schedules: unknown[] }[] };
    expect(items.map((j) => j.name)).toEqual(["ingest"]);
    expect(items[0]?.schedules).toHaveLength(1);

    expect(((await (await get("/jobs/ingest")).json()) as { name: string }).name).toBe("ingest");
    const missing = await get("/jobs/nope");
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: { message: 'job "nope" does not exist' } });
  });

  it("lists schedules with filters", async () => {
    const res = await get("/schedules?targetType=job&target=ingest");
    expect(((await res.json()) as { items: { name: string }[] }).items.map((s) => s.name)).toEqual([
      "hourly",
    ]);
    const invalid = await get("/schedules?targetType=other");
    expect(invalid.status).toBe(400);
    expect(((await invalid.json()) as { error: { message: string } }).error.message).toContain(
      "targetType",
    );
  });
});

describe("manual runs", () => {
  it("starts a run with overrides for operators and M2M clients with execute", async () => {
    const res = await post("/jobs/ingest/runs", "operator", { input: { day: "2026-10-23" } });
    expect(res.status).toBe(202);
    const execution = (await res.json()) as Execution;
    expect(execution).toMatchObject({
      status: "PENDING",
      triggeredBy: "user:google_alice",
      override: { input: { day: "2026-10-23" } },
    });
    expect(deps.engine.executions.has(deps.engine.executionArnFor(execution.id))).toBe(true);

    const byClient = (await (await post("/jobs/ingest/runs", "m2m")).json()) as Execution;
    expect(byClient).toMatchObject({ triggeredBy: "client:ci", override: null });
  });

  it("forbids viewers, and rejects unknown jobs, invalid bodies and disallowed overrides", async () => {
    expect((await post("/jobs/ingest/runs", "viewer", {})).status).toBe(403);
    expect((await post("/jobs/nope/runs", "operator", {})).status).toBe(404);
    expect((await post("/jobs/ingest/runs", "operator", { unknown: 1 })).status).toBe(400);
    expect((await post("/jobs/ingest/runs", "operator", { timeoutSeconds: 0 })).status).toBe(400);
    const notAllowed = await post("/jobs/ingest/runs", "operator", { timeoutSeconds: 60 });
    expect(notAllowed.status).toBe(400);
    expect(((await notAllowed.json()) as { error: { message: string } }).error.message).toContain(
      "does not allow overriding timeoutSeconds",
    );
  });

  it("returns the same execution for a repeated Idempotency-Key", async () => {
    const headers = { "idempotency-key": "k1" };
    const first = (await (
      await post("/jobs/ingest/runs", "operator", {}, headers)
    ).json()) as Execution;
    const again = await post("/jobs/ingest/runs", "operator", {}, headers);
    expect(again.status).toBe(202);
    expect(((await again.json()) as Execution).id).toBe(first.id);
    expect(deps.engine.executions.size).toBe(1);
    const reused = await post("/jobs/ingest/runs", "operator", { input: { x: 1 } }, headers);
    expect(reused.status).toBe(400);
  });

  it("reports 503 when the run cannot be started", async () => {
    deps.engine.failNextStart = new Error("throttled");
    const res = await post("/jobs/ingest/runs", "operator", {});
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      error: { message: "could not start the job: throttled" },
    });
  });
});

describe("executions", () => {
  const start = async () =>
    (await (await post("/jobs/ingest/runs", "operator", {})).json()) as Execution;

  it("lists, filters and pages executions", async () => {
    const a = await start();
    const b = await start();
    const page = await get("/executions?job=ingest&limit=1");
    const body = (await page.json()) as { items: Execution[]; nextCursor: string };
    expect(body.items.map((e) => e.id)).toEqual([b.id]);
    const next = (await (await get(`/executions?cursor=${body.nextCursor}`)).json()) as {
      items: Execution[];
      nextCursor: null;
    };
    expect(next).toEqual({ items: [expect.objectContaining({ id: a.id })], nextCursor: null });

    const filtered = await get(
      "/executions?status=RUNNING&from=2000-01-01T00:00:00Z&to=2100-01-01T00:00:00Z",
    );
    expect(((await filtered.json()) as { items: unknown[] }).items).toEqual([]);
    expect((await get("/executions?status=DONE")).status).toBe(400);
    expect((await get("/executions?cursor=not-a-uuid")).status).toBe(400);
    expect((await get("/executions?limit=1000")).status).toBe(400);
  });

  it("shows one execution", async () => {
    const started = await start();
    expect(((await (await get(`/executions/${started.id}`)).json()) as Execution).id).toBe(
      started.id,
    );
    expect((await get(`/executions/${crypto.randomUUID()}`)).status).toBe(404);
    expect((await get("/executions/abc")).status).toBe(400);
  });

  it("stops a running execution, and conflicts when it has finished", async () => {
    const started = await start();
    expect((await post(`/executions/${started.id}/stop`, "viewer")).status).toBe(403);
    const stopped = await post(`/executions/${started.id}/stop`, "m2m");
    expect(stopped.status).toBe(202);
    expect(((await stopped.json()) as Execution).status).toBe("ABORTED");
    const again = await post(`/executions/${started.id}/stop`, "operator");
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ error: { message: "execution is already ABORTED" } });
  });

  it("returns logs, and rejects invalid tokens", async () => {
    const started = await start();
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
      .where(eq(schema.executions.id, started.id));
    deps.logs.add("/aws/lambda/ingest", { timestamp: 1_500_000, message: "hello", stream: "s" });

    const res = await get(`/executions/${started.id}/logs?since=0`);
    expect(await res.json()).toEqual({
      events: [{ timestamp: 1_500_000, message: "hello" }],
      nextToken: null,
      running: false,
    });
    expect((await get(`/executions/${started.id}/logs?nextToken=bad`)).status).toBe(400);
    expect((await get(`/executions/${crypto.randomUUID()}/logs`)).status).toBe(404);
  });
});

it("hides unexpected errors from the services", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  deps.db = {
    select: () => {
      throw new Error("db down");
    },
  } as unknown as Db;
  const res = await get("/jobs");
  expect(res.status).toBe(500);
  expect(await res.json()).toEqual({ error: { message: "internal server error" } });
});
