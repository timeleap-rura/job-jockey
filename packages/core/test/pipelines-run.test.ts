import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { Db } from "../src/db/client.ts";
import { executions, jobs, pipelineRuns, pipelines } from "../src/db/schema.ts";
import { prepareRun } from "../src/executions/prepare.ts";
import { startScheduledRun } from "../src/pipelines/operations.ts";
import {
  advanceAfterExecution,
  advanceAndStart,
  advanceRun,
  endRun,
  promoteAndStart,
  promoteQueuedRuns,
  startNodes,
} from "../src/pipelines/run.ts";
import { MemoryWorkflowEngine } from "../src/ports/memory.ts";
import { pipelineRunSpanContext } from "../src/telemetry/spans.ts";
import { createTestDb } from "../src/testing/db.ts";
import { insertExecution, insertJob } from "./support/executions.ts";
import {
  finishNode,
  insertPipeline,
  insertPipelineSchedule,
  node,
  nodeExecution,
  nodeRows,
  nodeStatuses,
} from "./support/pipelines.ts";

let db: Db;
let close: () => Promise<void>;
let engine: MemoryWorkflowEngine;

beforeEach(async () => {
  ({ db, close } = await createTestDb());
  engine = new MemoryWorkflowEngine();
});
afterEach(async () => {
  await close();
});

const run = async (id: string) =>
  (await db.select().from(pipelineRuns).where(eq(pipelineRuns.id, id)))[0];

// ingest-pos and ingest-ec fan in to aggregate; alert runs only if aggregate fails.
async function setup(overrides: Partial<typeof pipelines.$inferInsert> = {}) {
  for (const name of ["ingest-pos", "ingest-ec", "aggregate", "alert"]) {
    await insertJob(db, name, { defaultInput: { job: name, keep: "job" } });
  }
  const pipeline = await insertPipeline(
    db,
    "nightly",
    [
      node("ingest-pos"),
      node("ingest-ec", [], { input: { source: "ec", keep: "node", day: "node" } }),
      node("aggregate", ["ingest-pos", "ingest-ec"]),
      node("alert", ["aggregate"], { triggerRule: "one_failed" }),
    ],
    overrides,
  );
  const schedule = await insertPipelineSchedule(db, pipeline.id, { day: "2026-10-23" });
  return { pipeline, schedule };
}

const scheduled = (
  ids: { pipeline: { id: string }; schedule: { id: string } },
  scheduledAt = "2026-10-24T02:00:00Z",
) => ({
  trigger: "scheduled",
  pipelineId: ids.pipeline.id,
  scheduleId: ids.schedule.id,
  scheduledAt,
});

const deps = () => ({ db, engine });

describe("scheduled runs", () => {
  test("record the run and its nodes, and start the nodes without upstream", async () => {
    const ids = await setup();
    const started = await startScheduledRun(deps(), scheduled(ids));
    expect(started).toEqual({
      pipelineRunId: expect.any(String),
      created: true,
      status: "RUNNING",
    });
    const id = started.pipelineRunId;
    expect(await run(id)).toMatchObject({
      pipelineId: ids.pipeline.id,
      scheduleId: ids.schedule.id,
      trigger: "scheduled",
      triggeredBy: "scheduler",
      status: "RUNNING",
      scheduledAt: new Date("2026-10-24T02:00:00Z"),
      error: null,
      finishedAt: null,
    });
    const jobIds = Object.fromEntries((await db.select().from(jobs)).map((j) => [j.name, j.id]));
    expect((await run(id))?.pipelineSnapshot).toEqual({
      pipelineName: "nightly",
      input: { day: "2026-10-23" },
      timeoutSeconds: 3600,
      nodes: [
        { ...node("ingest-pos"), jobId: jobIds["ingest-pos"] },
        {
          ...node("ingest-ec", [], { input: { source: "ec", keep: "node", day: "node" } }),
          jobId: jobIds["ingest-ec"],
        },
        { ...node("aggregate", ["ingest-pos", "ingest-ec"]), jobId: jobIds.aggregate },
        { ...node("alert", ["aggregate"], { triggerRule: "one_failed" }), jobId: jobIds.alert },
      ],
    });
    expect(await nodeStatuses(db, id)).toEqual({
      "ingest-pos": "RUNNING",
      "ingest-ec": "RUNNING",
      aggregate: "PENDING",
      alert: "PENDING",
    });

    const execution = await nodeExecution(db, id, "ingest-ec");
    expect(execution).toMatchObject({
      jobId: jobIds["ingest-ec"],
      trigger: "pipeline",
      triggeredBy: "scheduler",
      pipelineRunId: id,
      nodeId: "ingest-ec",
      status: "PENDING",
      scheduleId: null,
      scheduledAt: new Date("2026-10-24T02:00:00Z"),
      sfnExecutionArn: engine.executionArnFor(execution?.id as string),
    });
    expect((await nodeRows(db, id))["ingest-ec"]?.executionId).toBe(execution?.id);
    expect([...engine.executions.values()].map((e) => JSON.parse(e.input as string))).toEqual(
      expect.arrayContaining([{ trigger: "pipeline", executionId: execution?.id }]),
    );
    expect(engine.executions.size).toBe(2);
  });

  test("hand each node its input: the job's, then the node's, then the run's", async () => {
    const ids = await setup();
    const { pipelineRunId } = await startScheduledRun(deps(), scheduled(ids));
    const execution = await nodeExecution(db, pipelineRunId, "ingest-ec");
    const state = await prepareRun(db, {
      executionArn: execution?.sfnExecutionArn as string,
      input: { trigger: "pipeline", executionId: execution?.id },
    });
    expect(state.lambda?.payload).toEqual({
      input: { job: "ingest-ec", keep: "node", source: "ec", day: "2026-10-23" },
      context: {
        executionId: execution?.id,
        jobName: "ingest-ec",
        trigger: "pipeline",
        scheduledAt: "2026-10-24T02:00:00.000Z",
        attempt: 1,
        pipelineRunId,
        nodeId: "ingest-ec",
        // Nodes are in the trace of their run.
        traceparent: expect.stringMatching(
          new RegExp(
            `^00-${pipelineRunSpanContext(pipelineRunId as string).traceId}-[0-9a-f]{16}-01$`,
          ),
        ),
      },
    });
  });

  test("fail Prepare for an execution whose node is not in the run", async () => {
    const ids = await setup();
    const { pipelineRunId } = await startScheduledRun(deps(), scheduled(ids));
    const job = await insertJob(db, "other");
    const stray = await insertExecution(db, job.id, {
      trigger: "pipeline",
      pipelineRunId,
      nodeId: "nope",
    });
    await expect(
      prepareRun(db, {
        executionArn: engine.executionArnFor(stray.id),
        input: { trigger: "pipeline", executionId: stray.id },
      }),
    ).rejects.toThrow(`node "nope" of pipeline run ${pipelineRunId} does not exist`);
  });

  test("return the first run for a repeated delivery of the same scheduled time", async () => {
    const ids = await setup();
    const first = await startScheduledRun(deps(), scheduled(ids));
    const again = await startScheduledRun(deps(), scheduled(ids));
    expect(again).toEqual({ ...first, created: false });
    expect(await db.select().from(pipelineRuns)).toHaveLength(1);
    expect(engine.executions.size).toBe(2);
  });

  test("use the time received when the scheduled time is missing or not filled in", async () => {
    const ids = await setup();
    const now = new Date("2026-10-24T03:00:00Z");
    const { pipelineRunId } = await startScheduledRun(
      deps(),
      scheduled(ids, "<aws.scheduler.scheduled-time>"),
      now,
    );
    expect((await run(pipelineRunId))?.scheduledAt).toEqual(now);
    const { scheduledAt: _, ...withoutTime } = scheduled(ids);
    const later = new Date("2026-10-24T04:00:00Z");
    const second = await startScheduledRun(deps(), withoutTime, later);
    expect((await run(second.pipelineRunId))?.scheduledAt).toEqual(later);
  });

  test("skip the run when the concurrency policy says so", async () => {
    const ids = await setup({ concurrency: { policy: "skip", max: 1 } });
    await startScheduledRun(deps(), scheduled(ids));
    const skipped = await startScheduledRun(deps(), scheduled(ids, "2026-10-25T02:00:00Z"));
    expect(skipped.status).toBe("SKIPPED");
    expect(await run(skipped.pipelineRunId)).toMatchObject({
      status: "SKIPPED",
      error: { error: "ConcurrencyLimit", cause: '1 run(s) of "nightly" running (max 1)' },
      finishedAt: expect.any(Date),
    });
    expect(Object.values(await nodeStatuses(db, skipped.pipelineRunId))).toEqual([
      "SKIPPED",
      "SKIPPED",
      "SKIPPED",
      "SKIPPED",
    ]);
    expect(engine.executions.size).toBe(2);
  });

  test("allow runs side by side by default", async () => {
    const ids = await setup();
    await startScheduledRun(deps(), scheduled(ids));
    const second = await startScheduledRun(deps(), scheduled(ids, "2026-10-25T02:00:00Z"));
    expect(second.status).toBe("RUNNING");
  });

  test("reject invalid input, deleted pipelines, missing schedules and missing jobs", async () => {
    const ids = await setup();
    await expect(startScheduledRun(deps(), { trigger: "scheduled" })).rejects.toThrow(
      "invalid pipeline-starter input",
    );
    await expect(
      startScheduledRun(deps(), { ...scheduled(ids), pipelineId: crypto.randomUUID() }),
    ).rejects.toThrow("pipeline does not exist");
    await expect(
      startScheduledRun(deps(), { ...scheduled(ids), scheduleId: crypto.randomUUID() }),
    ).rejects.toThrow("does not exist");
    await db.update(jobs).set({ deletedAt: new Date() }).where(eq(jobs.name, "alert"));
    await expect(startScheduledRun(deps(), scheduled(ids))).rejects.toThrow(
      'pipeline "nightly" uses jobs that do not exist: alert',
    );
    await db.update(pipelines).set({ deletedAt: new Date() });
    await expect(startScheduledRun(deps(), scheduled(ids))).rejects.toThrow(
      'pipeline "nightly" has been deleted',
    );
    expect(await db.select().from(pipelineRuns)).toEqual([]);
  });
});

describe("advancing a run", () => {
  const start = async () => {
    const ids = await setup();
    return (await startScheduledRun(deps(), scheduled(ids))).pipelineRunId;
  };

  test("waits for every upstream of a fan-in, and starts it once", async () => {
    const id = await start();
    await finishNode(db, id, "ingest-pos", "SUCCEEDED");
    expect(await advanceAndStart(deps(), id)).toEqual({ status: "RUNNING", toStart: [] });
    expect((await nodeStatuses(db, id)).aggregate).toBe("PENDING");

    await finishNode(db, id, "ingest-ec", "SUCCEEDED");
    const advanced = await advanceAndStart(deps(), id);
    const aggregate = await nodeExecution(db, id, "aggregate");
    expect(advanced).toEqual({ status: "RUNNING", toStart: [aggregate?.id] });
    // A second event for the same upstream (or a reconciler pass) does not start it again.
    await advanceAndStart(deps(), id);
    expect(
      (await db.select().from(executions)).filter((e) => e.nodeId === "aggregate"),
    ).toHaveLength(1);
    expect(engine.executions.size).toBe(3);
    expect(await nodeStatuses(db, id)).toMatchObject({
      "ingest-pos": "SUCCEEDED",
      "ingest-ec": "SUCCEEDED",
      aggregate: "RUNNING",
    });

    await finishNode(db, id, "aggregate", "SUCCEEDED");
    expect((await advanceAndStart(deps(), id)).status).toBe("SUCCEEDED");
    expect((await nodeStatuses(db, id)).alert).toBe("SKIPPED");
    expect(await run(id)).toMatchObject({
      status: "SUCCEEDED",
      error: null,
      finishedAt: expect.any(Date),
    });
  });

  test("fails downstream nodes, runs one_failed nodes, and fails the run", async () => {
    const id = await start();
    await finishNode(db, id, "ingest-ec", "TIMED_OUT");
    await advanceAndStart(deps(), id);
    expect(await nodeStatuses(db, id)).toEqual({
      "ingest-pos": "RUNNING",
      "ingest-ec": "TIMED_OUT",
      aggregate: "UPSTREAM_FAILED",
      alert: "RUNNING",
    });
    await finishNode(db, id, "alert", "SUCCEEDED");
    expect((await advanceAndStart(deps(), id)).status).toBe("RUNNING");
    // The run ends when every node has.
    await finishNode(db, id, "ingest-pos", "SUCCEEDED");
    expect((await advanceAndStart(deps(), id)).status).toBe("FAILED");
    expect(await run(id)).toMatchObject({
      status: "FAILED",
      error: { error: "Pipeline.NodeFailed", cause: "failed nodes: ingest-ec" },
    });
  });

  test("treats a node skipped by its job's concurrency policy as neither success nor failure", async () => {
    const id = await start();
    await finishNode(db, id, "ingest-pos", "SKIPPED");
    await finishNode(db, id, "ingest-ec", "SUCCEEDED");
    expect((await advanceAndStart(deps(), id)).status).toBe("SUCCEEDED");
    expect(await nodeStatuses(db, id)).toEqual({
      "ingest-pos": "SKIPPED",
      "ingest-ec": "SUCCEEDED",
      aggregate: "SKIPPED",
      alert: "SKIPPED",
    });
  });

  test("records a run failed only through upstream failures without a cause", async () => {
    const id = await start();
    // Both roots stopped by hand: ABORTED counts as failed.
    await finishNode(db, id, "ingest-pos", "ABORTED");
    await finishNode(db, id, "ingest-ec", "ABORTED");
    await advanceAndStart(deps(), id);
    await finishNode(db, id, "alert", "FAILED");
    await advanceAndStart(deps(), id);
    expect((await run(id))?.error).toEqual({
      error: "Pipeline.NodeFailed",
      cause: "failed nodes: ingest-pos, ingest-ec, alert",
    });
  });

  test("starts nodes whose workflow did not start, on the next advance", async () => {
    const id = await start();
    await finishNode(db, id, "ingest-pos", "SUCCEEDED");
    await finishNode(db, id, "ingest-ec", "SUCCEEDED");
    engine.failNextStart = new Error("throttled");
    await expect(advanceAndStart(deps(), id)).rejects.toThrow(
      /could not start 1 node\(s\): .*: throttled/,
    );
    const aggregate = await nodeExecution(db, id, "aggregate");
    expect(aggregate).toMatchObject({ status: "PENDING", sfnExecutionArn: null });
    await advanceAndStart(deps(), id);
    expect((await nodeExecution(db, id, "aggregate"))?.sfnExecutionArn).toBe(
      engine.executionArnFor(aggregate?.id as string),
    );
  });

  test("does not start a workflow twice, also when another advance started it meanwhile", async () => {
    const id = await start();
    const pos = await nodeExecution(db, id, "ingest-pos");
    // Already started: nothing to do.
    await startNodes(deps(), [pos?.id as string]);
    expect(engine.executions.size).toBe(2);

    const job = await insertJob(db, "late");
    const late = await insertExecution(db, job.id, { trigger: "pipeline", pipelineRunId: id });
    // Another advance starts it between this one's check and its start.
    const realDescribe = engine.describe.bind(engine);
    const realStart = engine.start.bind(engine);
    let checks = 0;
    engine.describe = async (arn) => (checks++ === 0 ? null : realDescribe(arn));
    engine.start = async (name, input) => {
      await realStart(name, input);
      throw new Error("ExecutionAlreadyExists");
    };
    await startNodes(deps(), [late.id]);
    expect((await db.select().from(executions).where(eq(executions.id, late.id)))[0]).toMatchObject(
      {
        sfnExecutionArn: engine.executionArnFor(late.id),
      },
    );
  });

  test("advances the run of a node execution, and nothing for other executions", async () => {
    const id = await start();
    const pos = await finishNode(db, id, "ingest-pos", "SUCCEEDED");
    expect(await advanceAfterExecution(deps(), pos.id)).toEqual({
      pipelineRunId: id,
      status: "RUNNING",
      toStart: [],
    });
    const job = await insertJob(db, "single");
    const single = await insertExecution(db, job.id);
    expect(await advanceAfterExecution(deps(), single.id)).toBeNull();
    expect(await advanceAfterExecution(deps(), crypto.randomUUID())).toBeNull();
    await expect(advanceRun(db, crypto.randomUUID())).rejects.toThrow("does not exist");
  });
});

describe("ending a run", () => {
  test("stops running nodes, and pending nodes never run", async () => {
    const ids = await setup();
    const { pipelineRunId: id } = await startScheduledRun(deps(), scheduled(ids));
    await finishNode(db, id, "ingest-pos", "SUCCEEDED");
    const ec = await nodeExecution(db, id, "ingest-ec");
    const now = new Date("2026-10-24T05:00:00Z");
    const error = { error: "Pipeline.Stopped", cause: "stopped by user:alice" };
    expect(await endRun(deps(), id, "ABORTED", error, now)).toBe(true);

    expect(await run(id)).toMatchObject({ status: "ABORTED", error, finishedAt: now });
    expect(engine.stopped).toEqual([
      { executionArn: ec?.sfnExecutionArn, cause: "stopped by user:alice" },
    ]);
    expect(await nodeExecution(db, id, "ingest-ec")).toMatchObject({
      status: "ABORTED",
      error: { error: "Execution.ABORTED", cause: "stopped by user:alice" },
    });
    expect(await nodeStatuses(db, id)).toEqual({
      "ingest-pos": "SUCCEEDED",
      "ingest-ec": "ABORTED",
      aggregate: "ABORTED",
      alert: "ABORTED",
    });
    // Ending again, or advancing, changes nothing.
    expect(await endRun(deps(), id, "TIMED_OUT", error)).toBe(false);
    expect(await advanceAndStart(deps(), id)).toEqual({ status: "ABORTED", toStart: [] });
    expect(engine.executions.size).toBe(2);
    expect(await endRun(deps(), crypto.randomUUID(), "ABORTED", error)).toBe(false);
  });

  test("aborts node executions whose workflow never started", async () => {
    const ids = await setup();
    engine.failNextStart = new Error("throttled");
    await expect(startScheduledRun(deps(), scheduled(ids))).rejects.toThrow("could not start");
    const [created] = await db.select().from(pipelineRuns);
    const id = created?.id as string;
    await endRun(deps(), id, "TIMED_OUT", { error: "Pipeline.Timeout", cause: null });
    expect((await nodeExecution(db, id, "ingest-pos"))?.status).toBe("ABORTED");
    expect((await nodeExecution(db, id, "ingest-pos"))?.error).toEqual({
      error: "Execution.Stopped",
      cause: "Pipeline.Timeout",
    });
    expect((await run(id))?.status).toBe("TIMED_OUT");
  });
});

describe("queued runs (concurrency policy: queue)", () => {
  const queueSetup = (maxWaitSeconds = 3600) =>
    setup({ concurrency: { policy: "queue", max: 1, maxWaitSeconds } });

  test("wait while the pipeline runs max runs, and start in order as runs finish", async () => {
    const ids = await queueSetup();
    const first = await startScheduledRun(deps(), scheduled(ids, "2026-10-24T02:00:00Z"));
    const second = await startScheduledRun(deps(), scheduled(ids, "2026-10-25T02:00:00Z"));
    const third = await startScheduledRun(deps(), scheduled(ids, "2026-10-26T02:00:00Z"));
    expect([first.status, second.status, third.status]).toEqual(["RUNNING", "PENDING", "PENDING"]);
    expect(await run(second.pipelineRunId)).toMatchObject({ startedAt: null, error: null });
    expect(Object.values(await nodeStatuses(db, second.pipelineRunId))).toEqual([
      "PENDING",
      "PENDING",
      "PENDING",
      "PENDING",
    ]);
    expect(engine.executions.size).toBe(2);

    // The first run ends: the second starts its roots, the third keeps waiting.
    for (const node of ["ingest-pos", "ingest-ec"]) {
      await finishNode(db, first.pipelineRunId, node, "FAILED");
    }
    await advanceAndStart(deps(), first.pipelineRunId);
    await finishNode(db, first.pipelineRunId, "alert", "SUCCEEDED");
    expect((await advanceAndStart(deps(), first.pipelineRunId)).status).toBe("FAILED");
    expect(await run(second.pipelineRunId)).toMatchObject({
      status: "RUNNING",
      startedAt: expect.any(Date),
    });
    expect((await nodeStatuses(db, second.pipelineRunId))["ingest-pos"]).toBe("RUNNING");
    expect((await run(third.pipelineRunId))?.status).toBe("PENDING");

    // Stopping the second gives the slot to the third.
    await endRun(deps(), second.pipelineRunId, "ABORTED", {
      error: "Pipeline.Stopped",
      cause: "x",
    });
    expect((await run(third.pipelineRunId))?.status).toBe("RUNNING");
  });

  test("can be stopped while queued", async () => {
    const ids = await queueSetup();
    await startScheduledRun(deps(), scheduled(ids, "2026-10-24T02:00:00Z"));
    const queued = await startScheduledRun(deps(), scheduled(ids, "2026-10-25T02:00:00Z"));
    const error = { error: "Pipeline.Stopped", cause: "stopped by user:alice" };
    expect(await endRun(deps(), queued.pipelineRunId, "ABORTED", error)).toBe(true);
    expect(await run(queued.pipelineRunId)).toMatchObject({ status: "ABORTED", error });
    expect(Object.values(await nodeStatuses(db, queued.pipelineRunId))).toEqual([
      "ABORTED",
      "ABORTED",
      "ABORTED",
      "ABORTED",
    ]);
  });

  test("are skipped after maxWaitSeconds, or when the pipeline was deleted", async () => {
    const ids = await queueSetup(60);
    await startScheduledRun(deps(), scheduled(ids, "2026-10-24T02:00:00Z"));
    const queued = await startScheduledRun(deps(), scheduled(ids, "2026-10-25T02:00:00Z"));
    const fresh = await startScheduledRun(deps(), scheduled(ids, "2026-10-26T02:00:00Z"));
    await db
      .update(pipelineRuns)
      .set({ createdAt: new Date(Date.now() - 61_000) })
      .where(eq(pipelineRuns.id, queued.pipelineRunId));
    expect(await promoteQueuedRuns(db, ids.pipeline.id)).toEqual({
      started: [],
      skipped: [queued.pipelineRunId],
    });
    expect(await run(queued.pipelineRunId)).toMatchObject({
      status: "SKIPPED",
      error: {
        error: "QueueTimeout",
        cause: 'waited 60s for a slot; 1 run(s) of "nightly" running (max 1)',
      },
      finishedAt: expect.any(Date),
    });
    expect(Object.values(await nodeStatuses(db, queued.pipelineRunId))).toContain("SKIPPED");

    await db.update(pipelines).set({ deletedAt: new Date() });
    expect(await promoteQueuedRuns(db, ids.pipeline.id)).toEqual({
      started: [],
      skipped: [fresh.pipelineRunId],
    });
    expect((await run(fresh.pipelineRunId))?.error).toEqual({
      error: "Pipeline.Deleted",
      cause: 'pipeline "nightly" has been deleted',
    });
    expect(await promoteQueuedRuns(db, crypto.randomUUID())).toEqual({ started: [], skipped: [] });
  });

  test("start when the pipeline no longer queues", async () => {
    const ids = await queueSetup();
    await startScheduledRun(deps(), scheduled(ids, "2026-10-24T02:00:00Z"));
    const queued = await startScheduledRun(deps(), scheduled(ids, "2026-10-25T02:00:00Z"));
    await db.update(pipelines).set({ concurrency: { policy: "allow", max: 1 } });
    expect((await promoteAndStart(deps(), ids.pipeline.id)).started).toEqual([
      queued.pipelineRunId,
    ]);
    expect((await nodeStatuses(db, queued.pipelineRunId))["ingest-pos"]).toBe("RUNNING");
  });
});
