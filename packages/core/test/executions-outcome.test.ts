import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { Db } from "../src/db/client.ts";
import { executions } from "../src/db/schema.ts";
import { recordWorkflowOutcome, type WorkflowOutcome } from "../src/executions/outcome.ts";
import { reconcileExecutions } from "../src/executions/reconcile.ts";
import { MemoryWorkflowEngine } from "../src/ports/memory.ts";
import { createTestDb } from "../src/testing/db.ts";
import { insertExecution, insertJob, insertSchedule, sfnArn } from "./support/executions.ts";

let db: Db;
let close: () => Promise<void>;

beforeEach(async () => {
  ({ db, close } = await createTestDb());
});
afterEach(async () => {
  await close();
});

const STOP = new Date("2026-10-24T03:00:00Z");
const outcome = (overrides: Partial<WorkflowOutcome>): WorkflowOutcome => ({
  executionArn: sfnArn("x"),
  status: "ABORTED",
  input: null,
  stopDate: STOP,
  error: null,
  cause: null,
  ...overrides,
});
const row = async (id: string) =>
  (await db.select().from(executions).where(eq(executions.id, id)))[0];

describe("recordWorkflowOutcome", () => {
  test("ignores workflows that have not finished", async () => {
    expect(await recordWorkflowOutcome(db, outcome({ status: "RUNNING" }))).toBeNull();
    expect(await recordWorkflowOutcome(db, outcome({ status: "PENDING_REDRIVE" }))).toBeNull();
  });

  test("records stops and state machine timeouts of running executions", async () => {
    const job = await insertJob(db, "ingest");
    const running = await insertExecution(db, job.id, {
      status: "RUNNING",
      sfnExecutionArn: sfnArn("a"),
    });
    expect(
      await recordWorkflowOutcome(
        db,
        outcome({ executionArn: sfnArn("a"), cause: "stopped by user:bob" }),
      ),
    ).toEqual({ executionId: running.id, status: "ABORTED", pipelineRunId: null, changed: true });
    expect(await row(running.id)).toMatchObject({
      status: "ABORTED",
      finishedAt: STOP,
      error: { error: "Execution.ABORTED", cause: "stopped by user:bob" },
    });

    const other = await insertExecution(db, job.id, {
      status: "RUNNING",
      sfnExecutionArn: sfnArn("b"),
    });
    await recordWorkflowOutcome(
      db,
      outcome({ executionArn: sfnArn("b"), status: "TIMED_OUT", error: "States.Timeout" }),
    );
    expect(await row(other.id)).toMatchObject({
      status: "TIMED_OUT",
      error: { error: "States.Timeout", cause: null },
    });
  });

  test("keeps what the state machine's steps recorded", async () => {
    const job = await insertJob(db, "ingest");
    const done = await insertExecution(db, job.id, {
      status: "TIMED_OUT",
      sfnExecutionArn: sfnArn("a"),
      error: { error: "States.Timeout", cause: null },
    });
    expect(
      await recordWorkflowOutcome(
        db,
        outcome({ executionArn: sfnArn("a"), status: "FAILED", error: "States.Timeout" }),
      ),
    ).toEqual({ executionId: done.id, status: "TIMED_OUT", pipelineRunId: null, changed: false });
  });

  test("finds manual runs by the id in the input, and records the ARN", async () => {
    const job = await insertJob(db, "ingest");
    const pending = await insertExecution(db, job.id);
    await recordWorkflowOutcome(
      db,
      outcome({
        executionArn: sfnArn(pending.id),
        status: "SUCCEEDED",
        error: "ignored",
        input: JSON.stringify({ trigger: "manual", executionId: pending.id }),
        stopDate: null,
      }),
      STOP,
    );
    expect(await row(pending.id)).toMatchObject({
      status: "SUCCEEDED",
      error: null,
      finishedAt: STOP,
      sfnExecutionArn: sfnArn(pending.id),
    });
  });

  test("records scheduled runs that failed before Prepare recorded them", async () => {
    const job = await insertJob(db, "ingest");
    const schedule = await insertSchedule(db, job.id);
    const input = (overrides: object) =>
      JSON.stringify({
        trigger: "scheduled",
        jobId: job.id,
        scheduleId: schedule.id,
        ...overrides,
      });

    const recorded = await recordWorkflowOutcome(
      db,
      outcome({
        status: "FAILED",
        error: "Runtime.HandlerError",
        cause: "job has been deleted",
        input: input({ scheduledAt: "2026-10-24T02:00:00Z" }),
      }),
    );
    expect(await row(recorded?.executionId as string)).toMatchObject({
      jobId: job.id,
      scheduleId: schedule.id,
      trigger: "scheduled",
      triggeredBy: "scheduler",
      status: "FAILED",
      scheduledAt: new Date("2026-10-24T02:00:00Z"),
      sfnExecutionArn: sfnArn("x"),
      error: { error: "Runtime.HandlerError", cause: "job has been deleted" },
    });

    const unscheduled = await recordWorkflowOutcome(
      db,
      outcome({
        executionArn: sfnArn("y"),
        status: "FAILED",
        input: input({ scheduleId: crypto.randomUUID(), scheduledAt: "not a date" }),
      }),
    );
    expect(await row(unscheduled?.executionId as string)).toMatchObject({
      scheduleId: null,
      scheduledAt: null,
      error: null,
    });
  });

  test("ignores workflows that are not ours", async () => {
    const job = await insertJob(db, "ingest");
    for (const input of [
      null,
      "not json",
      JSON.stringify({ other: true }),
      JSON.stringify({ trigger: "manual", executionId: crypto.randomUUID() }),
      JSON.stringify({
        trigger: "scheduled",
        jobId: crypto.randomUUID(),
        scheduleId: crypto.randomUUID(),
      }),
    ]) {
      expect(await recordWorkflowOutcome(db, outcome({ status: "FAILED", input }))).toBeNull();
    }
    expect(await db.select().from(executions).where(eq(executions.jobId, job.id))).toEqual([]);
  });
});

describe("reconcileExecutions", () => {
  const NOW = new Date("2026-10-24T04:00:00Z");
  const OLD = new Date("2026-10-24T03:00:00Z");
  let engine: MemoryWorkflowEngine;
  beforeEach(() => {
    engine = new MemoryWorkflowEngine();
  });

  test("finishes executions whose workflow ended, and leaves running ones", async () => {
    const job = await insertJob(db, "ingest");
    const lostEvent = await insertExecution(db, job.id, { status: "RUNNING", updatedAt: OLD });
    const arn = await engine.start(lostEvent.id, {});
    await db
      .update(executions)
      .set({ sfnExecutionArn: arn })
      .where(eq(executions.id, lostEvent.id));
    engine.finish(arn, "FAILED", { error: "States.Runtime", cause: "boom" });

    const longRun = await insertExecution(db, job.id, { status: "RUNNING", updatedAt: OLD });
    await engine.start(longRun.id, {});
    const fresh = await insertExecution(db, job.id, { status: "RUNNING" });
    await engine.start(fresh.id, {});

    const result = await reconcileExecutions({ db, engine }, { now: NOW });
    expect(result).toEqual({
      finished: [
        { executionId: lostEvent.id, status: "FAILED", pipelineRunId: null, changed: true },
      ],
      failed: [],
    });
    expect(await row(lostEvent.id)).toMatchObject({
      status: "FAILED",
      error: { error: "States.Runtime", cause: "boom" },
    });
    // The API died before recording the ARN; it is derived from the id and recorded now.
    expect(await row(longRun.id)).toMatchObject({
      status: "RUNNING",
      updatedAt: NOW,
      sfnExecutionArn: engine.executionArnFor(longRun.id),
    });
    expect((await row(fresh.id))?.status).toBe("RUNNING");
  });

  test("fails pending executions that were never started, and reports missing workflows", async () => {
    const job = await insertJob(db, "ingest");
    const neverStarted = await insertExecution(db, job.id, { updatedAt: OLD });
    const missing = await insertExecution(db, job.id, {
      status: "RUNNING",
      sfnExecutionArn: sfnArn("gone"),
      updatedAt: OLD,
    });
    const result = await reconcileExecutions({ db, engine }, { now: NOW });
    expect(result).toEqual({
      finished: [{ executionId: neverStarted.id, status: "FAILED" }],
      failed: [{ executionId: missing.id, message: `workflow ${sfnArn("gone")} does not exist` }],
    });
    expect(await row(neverStarted.id)).toMatchObject({
      status: "FAILED",
      error: { error: "Execution.NotStarted", cause: "the workflow was never started" },
      finishedAt: NOW,
    });
  });

  test("reports non-Error failures", async () => {
    const job = await insertJob(db, "ingest");
    const stale = await insertExecution(db, job.id, { status: "RUNNING", updatedAt: OLD });
    engine.describe = () => Promise.reject("throttled");
    expect((await reconcileExecutions({ db, engine }, { now: NOW })).failed).toEqual([
      { executionId: stale.id, message: "throttled" },
    ]);
  });
});
