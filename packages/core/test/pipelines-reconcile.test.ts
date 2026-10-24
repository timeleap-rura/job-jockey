import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, test } from "vitest";
import type { Db } from "../src/db/client.ts";
import { executions, pipelineRuns, pipelines, schedules } from "../src/db/schema.ts";
import { reconcileExecutions } from "../src/executions/reconcile.ts";
import { startScheduledRun } from "../src/pipelines/operations.ts";
import { reconcilePipelineRuns } from "../src/pipelines/reconcile.ts";
import { MemoryWorkflowEngine } from "../src/ports/memory.ts";
import { createTestDb } from "../src/testing/db.ts";
import { insertJob } from "./support/executions.ts";
import {
  finishNode,
  insertPipeline,
  insertPipelineSchedule,
  node,
  nodeExecution,
  nodeStatuses,
} from "./support/pipelines.ts";

let db: Db;
let close: () => Promise<void>;
let engine: MemoryWorkflowEngine;

const STARTED = new Date("2026-10-24T02:00:00Z");
const minutes = (n: number) => new Date(STARTED.getTime() + n * 60_000);

beforeEach(async () => {
  ({ db, close } = await createTestDb());
  engine = new MemoryWorkflowEngine();
});
afterEach(async () => {
  await close();
});

async function startRun(timeoutSec = 3600) {
  await insertJob(db, "extract");
  await insertJob(db, "load");
  const pipeline = await insertPipeline(db, "etl", [node("extract"), node("load", ["extract"])], {
    timeoutSec,
  });
  const schedule = await insertPipelineSchedule(db, pipeline.id);
  const { pipelineRunId } = await startScheduledRun(
    { db, engine },
    {
      trigger: "scheduled",
      pipelineId: pipeline.id,
      scheduleId: schedule.id,
      scheduledAt: STARTED.toISOString(),
    },
    STARTED,
  );
  return pipelineRunId;
}

const run = async (id: string) =>
  (await db.select().from(pipelineRuns).where(eq(pipelineRuns.id, id)))[0];

test("ends runs that ran past their timeout, stopping their nodes", async () => {
  const id = await startRun(600);
  expect(await reconcilePipelineRuns({ db, engine }, { now: minutes(9) })).toEqual({
    finished: [],
    failed: [],
  });
  const result = await reconcilePipelineRuns({ db, engine }, { now: minutes(11) });
  expect(result).toEqual({ finished: [{ pipelineRunId: id, status: "TIMED_OUT" }], failed: [] });
  expect(await run(id)).toMatchObject({
    status: "TIMED_OUT",
    error: {
      error: "Pipeline.Timeout",
      cause: "the run did not finish within timeoutSeconds (600)",
    },
    finishedAt: minutes(11),
  });
  expect(engine.stopped).toHaveLength(1);
  expect(await nodeStatuses(db, id)).toEqual({ extract: "ABORTED", load: "ABORTED" });
});

test("advances stale runs: a node finished without its event reaching the orchestrator", async () => {
  const id = await startRun();
  const extract = await nodeExecution(db, id, "extract");
  // The status change event was lost; reconcileExecutions finishes the execution from Step
  // Functions, and the run is advanced after it.
  await db
    .update(executions)
    .set({ status: "RUNNING", updatedAt: STARTED })
    .where(eq(executions.id, extract?.id as string));
  engine.finish(extract?.sfnExecutionArn as string, "SUCCEEDED");
  await db
    .update(executions)
    .set({ status: "SUCCEEDED" })
    .where(eq(executions.id, extract?.id as string));

  expect(await reconcilePipelineRuns({ db, engine }, { now: minutes(1) })).toEqual({
    finished: [],
    failed: [],
  });
  expect((await nodeStatuses(db, id)).load).toBe("PENDING");
  await reconcilePipelineRuns({ db, engine }, { now: minutes(6) });
  expect((await nodeStatuses(db, id)).load).toBe("RUNNING");
  expect(engine.executions.size).toBe(2);

  await finishNode(db, id, "load", "SUCCEEDED");
  expect(await reconcilePipelineRuns({ db, engine }, { now: minutes(20) })).toEqual({
    finished: [{ pipelineRunId: id, status: "SUCCEEDED" }],
    failed: [],
  });
});

test("starts nodes whose workflow did not start, which reconcileExecutions leaves alone", async () => {
  engine.failNextStart = new Error("throttled");
  const id = await startRun().catch(async () => (await db.select().from(pipelineRuns))[0]?.id);
  const extract = await nodeExecution(db, id as string, "extract");
  await db
    .update(executions)
    .set({ updatedAt: STARTED })
    .where(eq(executions.id, extract?.id as string));
  expect(await reconcileExecutions({ db, engine }, { now: minutes(10) })).toEqual({
    finished: [],
    failed: [],
  });
  expect((await nodeExecution(db, id as string, "extract"))?.status).toBe("PENDING");

  await reconcilePipelineRuns({ db, engine }, { now: minutes(10) });
  expect((await nodeExecution(db, id as string, "extract"))?.sfnExecutionArn).toBe(
    engine.executionArnFor(extract?.id as string),
  );
});

test("reports runs it could not handle", async () => {
  const id = await startRun(600);
  engine.stop = () => Promise.reject(new Error("denied"));
  expect(await reconcilePipelineRuns({ db, engine }, { now: minutes(11) })).toEqual({
    finished: [],
    failed: [{ pipelineRunId: id, message: "denied" }],
  });

  // A stale run whose node cannot be started.
  await db.update(pipelineRuns).set({ status: "RUNNING", updatedAt: STARTED });
  const extract = await nodeExecution(db, id, "extract");
  await db
    .update(executions)
    .set({ status: "PENDING", sfnExecutionArn: null })
    .where(eq(executions.id, extract?.id as string));
  engine.describe = () => Promise.reject("throttled");
  expect((await reconcilePipelineRuns({ db, engine }, { now: minutes(6) })).failed).toEqual([
    { pipelineRunId: id, message: `could not start 1 node(s): ${extract?.id}: throttled` },
  ]);
});

test("starts queued runs whose slot freed up, and skips those that waited too long", async () => {
  const first = await startRun();
  await db.update(pipelines).set({ concurrency: { policy: "queue", max: 1, maxWaitSeconds: 600 } });
  const [pipeline] = await db.select().from(pipelines);
  const schedule = (await db.select().from(schedules))[0];
  const queue = (at: Date) =>
    startScheduledRun(
      { db, engine },
      {
        trigger: "scheduled",
        pipelineId: pipeline?.id as string,
        scheduleId: schedule?.id as string,
        scheduledAt: at.toISOString(),
      },
      at,
    );
  const late = await queue(minutes(1));
  const later = await queue(minutes(2));
  expect([late.status, later.status]).toEqual(["PENDING", "PENDING"]);
  // The first run ended without the advance that would have promoted a queued run.
  await db.update(pipelineRuns).set({ status: "SUCCEEDED" }).where(eq(pipelineRuns.id, first));
  await db
    .update(pipelineRuns)
    .set({ createdAt: minutes(-20) })
    .where(eq(pipelineRuns.id, later.pipelineRunId));

  const result = await reconcilePipelineRuns({ db, engine }, { now: minutes(3) });
  expect(result).toEqual({
    finished: [{ pipelineRunId: later.pipelineRunId, status: "SKIPPED" }],
    failed: [],
  });
  expect((await run(late.pipelineRunId))?.status).toBe("RUNNING");
  expect((await nodeStatuses(db, late.pipelineRunId)).extract).toBe("RUNNING");
});

test("reports pipelines whose queued runs could not be handled", async () => {
  const first = await startRun();
  await db.update(pipelines).set({ concurrency: { policy: "queue", max: 1 } });
  await db.update(pipelineRuns).set({ status: "PENDING" }).where(eq(pipelineRuns.id, first));
  const [pipeline] = await db.select().from(pipelines);
  engine.describe = () => Promise.reject(new Error("throttled"));
  await db.update(executions).set({ sfnExecutionArn: null, status: "PENDING" });
  const result = await reconcilePipelineRuns({ db, engine }, { now: minutes(1) });
  expect(result.failed).toEqual([
    { pipelineRunId: `pipeline ${pipeline?.id}`, message: expect.stringContaining("throttled") },
  ]);
});
