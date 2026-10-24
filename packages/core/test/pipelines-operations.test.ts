import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { Db } from "../src/db/client.ts";
import { auditLogs, pipelineRuns } from "../src/db/schema.ts";
import type { Actor } from "../src/executions/manual.ts";
import { startManualPipelineRun, stopPipelineRun } from "../src/pipelines/operations.ts";
import { MemoryWorkflowEngine } from "../src/ports/memory.ts";
import { createTestDb } from "../src/testing/db.ts";
import { insertJob } from "./support/executions.ts";
import { insertPipeline, node, nodeExecution } from "./support/pipelines.ts";

let db: Db;
let close: () => Promise<void>;
let engine: MemoryWorkflowEngine;

const alice: Actor = { type: "user", id: "sub-1", name: "alice" };

beforeEach(async () => {
  ({ db, close } = await createTestDb());
  engine = new MemoryWorkflowEngine();
  await insertJob(db, "extract");
  await insertJob(db, "load");
  await insertPipeline(db, "etl", [node("extract"), node("load", ["extract"])], {
    manualRun: { overridable: ["input"] },
  });
});
afterEach(async () => {
  await close();
});

const deps = () => ({ db, engine });
const request = (extra = {}) => ({
  pipelineName: "etl",
  override: {},
  actor: alice,
  ...extra,
});

describe("manual pipeline runs", () => {
  test("start the run with the allowed overrides, and audit it", async () => {
    const run = await startManualPipelineRun(
      deps(),
      request({ override: { input: { day: "2026-10-23" } } }),
    );
    expect(run).toMatchObject({
      pipeline: "etl",
      trigger: "manual",
      triggeredBy: "user:alice",
      schedule: null,
      status: "RUNNING",
      override: { input: { day: "2026-10-23" } },
      input: { day: "2026-10-23" },
      timeoutSeconds: 3600,
      scheduledAt: null,
      nodes: [
        { id: "extract", status: "RUNNING", executionId: expect.any(String) },
        { id: "load", status: "PENDING", executionId: null },
      ],
    });
    expect(engine.executions.size).toBe(1);
    expect((await nodeExecution(db, run.id, "extract"))?.triggeredBy).toBe("user:alice");
    expect(await db.select().from(auditLogs)).toEqual([
      expect.objectContaining({
        actor: "user:alice",
        actorType: "user",
        action: "pipeline_run.start",
        resourceType: "pipeline_run",
        resourceId: run.id,
        detail: { pipeline: "etl", override: { input: { day: "2026-10-23" } } },
      }),
    ]);
  });

  test("reject unknown pipelines and overrides it does not allow", async () => {
    await expect(startManualPipelineRun(deps(), request({ pipelineName: "nope" }))).rejects.toThrow(
      expect.objectContaining({ code: "not_found", message: 'pipeline "nope" does not exist' }),
    );
    await expect(
      startManualPipelineRun(deps(), request({ override: { timeoutSeconds: 60 } })),
    ).rejects.toThrow(
      expect.objectContaining({
        code: "invalid",
        message:
          'pipeline "etl" does not allow overriding timeoutSeconds (manualRun.overridable: [input])',
      }),
    );
    expect(await db.select().from(pipelineRuns)).toEqual([]);
  });

  test("return the first run for a repeated Idempotency-Key", async () => {
    const first = await startManualPipelineRun(deps(), request({ idempotencyKey: "k1" }));
    const again = await startManualPipelineRun(deps(), request({ idempotencyKey: "k1" }));
    expect(again.id).toBe(first.id);
    expect(await db.select().from(pipelineRuns)).toHaveLength(1);
    await expect(
      startManualPipelineRun(deps(), request({ idempotencyKey: "k1", override: { input: {} } })),
    ).rejects.toThrow("already used for a different request");
  });

  test("return the run when its nodes could not start (the reconciler starts them)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    engine.failNextStart = new Error("throttled");
    const run = await startManualPipelineRun(deps(), request());
    expect(run.status).toBe("RUNNING");
    expect((await nodeExecution(db, run.id, "extract"))?.sfnExecutionArn).toBeNull();
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("throttled"));
  });
});

describe("stopping pipeline runs", () => {
  test("stops the run and its nodes, and audits it", async () => {
    const started = await startManualPipelineRun(deps(), request());
    const stopped = await stopPipelineRun(deps(), started.id, alice);
    expect(stopped).toMatchObject({
      status: "ABORTED",
      error: { error: "Pipeline.Stopped", cause: "stopped by user:alice" },
      nodes: [
        { id: "extract", status: "ABORTED" },
        { id: "load", status: "ABORTED" },
      ],
    });
    expect(engine.stopped).toHaveLength(1);
    expect(
      await db.select().from(auditLogs).where(eq(auditLogs.action, "pipeline_run.stop")),
    ).toEqual([expect.objectContaining({ resourceId: started.id, detail: { pipeline: "etl" } })]);
  });

  test("conflicts when the run has finished, and 404s for unknown runs", async () => {
    const started = await startManualPipelineRun(deps(), request());
    await stopPipelineRun(deps(), started.id, alice);
    await expect(stopPipelineRun(deps(), started.id, alice)).rejects.toThrow(
      expect.objectContaining({ code: "conflict", message: "pipeline run is already ABORTED" }),
    );
    await expect(stopPipelineRun(deps(), crypto.randomUUID(), alice)).rejects.toThrow(
      expect.objectContaining({ code: "not_found" }),
    );
  });
});
