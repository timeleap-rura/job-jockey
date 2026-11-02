import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { Db } from "../src/db/client.ts";
import { executions, jobs } from "../src/db/schema.ts";
import { prepareRun, QUEUE_POLL_SECONDS } from "../src/executions/prepare.ts";
import { attemptSpanContext, traceIdOf, traceparentOf } from "../src/telemetry/spans.ts";
import { createTestDb } from "../src/testing/db.ts";
import { functionArn } from "./support/config.ts";
import {
  CLUSTER,
  ecsJob,
  insertExecution,
  insertJob,
  insertSchedule,
  sfnArn,
  TASK_DEFINITION,
} from "./support/executions.ts";

let db: Db;
let close: () => Promise<void>;

beforeEach(async () => {
  ({ db, close } = await createTestDb());
});
afterEach(async () => {
  await close();
});

const rows = () => db.select().from(executions);

describe("scheduled runs", () => {
  test("record a RUNNING execution and hand the job's payload to the state machine", async () => {
    const job = await insertJob(db, "ingest");
    const schedule = await insertSchedule(db, job.id, "hourly", { from: "schedule", extra: 1 });
    const state = await prepareRun(db, {
      executionArn: sfnArn("s1"),
      input: {
        trigger: "scheduled",
        jobId: job.id,
        scheduleId: schedule.id,
        scheduledAt: "2026-10-24T01:00:00Z",
      },
    });

    const [row] = await rows();
    expect(row).toMatchObject({
      jobId: job.id,
      scheduleId: schedule.id,
      trigger: "scheduled",
      triggeredBy: "scheduler",
      status: "RUNNING",
      sfnExecutionArn: sfnArn("s1"),
      scheduledAt: new Date("2026-10-24T01:00:00Z"),
      finishedAt: null,
      error: null,
    });
    expect(row?.startedAt).toBeInstanceOf(Date);
    expect(row?.jobSnapshot).toEqual({
      jobName: "ingest",
      runner: "lambda",
      target: { functionArn: functionArn("ingest") },
      input: { from: "schedule", extra: 1 },
      timeoutSeconds: 600,
      retry: { maxAttempts: 0, intervalSeconds: 30, backoffRate: 2 },
      logGroup: "/aws/lambda/ingest",
    });
    expect(state).toEqual({
      executionId: row?.id,
      action: "run",
      runner: "lambda",
      timeoutSeconds: 600,
      attempt: 1,
      lambda: {
        functionArn: functionArn("ingest"),
        payload: {
          input: { from: "schedule", extra: 1 },
          context: {
            executionId: row?.id,
            jobName: "ingest",
            trigger: "scheduled",
            scheduledAt: "2026-10-24T01:00:00.000Z",
            attempt: 1,
            pipelineRunId: null,
            nodeId: null,
            // The trace of a job run alone is computed from the execution's id.
            traceparent: `00-${traceIdOf({ id: row?.id as string, pipelineRunId: null })}-${attemptSpanContext({ id: row?.id as string, pipelineRunId: null }, 1).spanId}-01`,
          },
        },
      },
    });
  });

  test("are idempotent when Step Functions retries the step", async () => {
    const job = await insertJob(db, "ingest");
    const schedule = await insertSchedule(db, job.id);
    const event = {
      executionArn: sfnArn("s1"),
      input: { trigger: "scheduled", jobId: job.id, scheduleId: schedule.id },
    };
    const first = await prepareRun(db, event);
    const second = await prepareRun(db, event);
    expect(second).toEqual(first);
    expect(await rows()).toHaveLength(1);
    expect((await rows())[0]?.scheduledAt).toBeNull();
  });

  test("fall back to the workflow's start time when the scheduled time is not a date", async () => {
    const job = await insertJob(db, "ingest");
    const schedule = await insertSchedule(db, job.id);
    const input = {
      trigger: "scheduled",
      jobId: job.id,
      scheduleId: schedule.id,
      // What MiniStack passes: the context attribute, not replaced.
      scheduledAt: "<aws.scheduler.scheduled-time>",
    };
    await prepareRun(db, { executionArn: sfnArn("s1"), input });
    await prepareRun(db, {
      executionArn: sfnArn("s2"),
      input,
      executionStartedAt: "2026-10-24T01:00:02.123Z",
    });
    expect((await rows()).map((r) => r.scheduledAt)).toEqual([
      null,
      new Date("2026-10-24T01:00:02.123Z"),
    ]);
  });

  test("fail for deleted or missing jobs and schedules, and invalid input", async () => {
    const job = await insertJob(db, "ingest");
    const schedule = await insertSchedule(db, job.id);
    const run = (input: unknown) => prepareRun(db, { executionArn: sfnArn("x"), input });

    await expect(run({ trigger: "scheduled" })).rejects.toThrow("invalid job-runner input");
    await expect(
      run({ trigger: "scheduled", jobId: crypto.randomUUID(), scheduleId: schedule.id }),
    ).rejects.toThrow("does not exist");
    await expect(
      run({ trigger: "scheduled", jobId: job.id, scheduleId: crypto.randomUUID() }),
    ).rejects.toThrow(/schedule .* does not exist/);
    await db.update(jobs).set({ deletedAt: new Date() }).where(eq(jobs.id, job.id));
    await expect(
      run({ trigger: "scheduled", jobId: job.id, scheduleId: schedule.id }),
    ).rejects.toThrow('job "ingest" has been deleted');
    expect(await rows()).toEqual([]);
  });
});

describe("manual runs", () => {
  test("claim the recorded execution and apply its overrides", async () => {
    const job = await insertJob(db, "ingest");
    const pending = await insertExecution(db, job.id, {
      // Replaces the job's input ({ from: "job" }) whole, not merged over it.
      override: { input: { day: "2026-10-23" }, timeoutSeconds: 60 },
    });
    const state = await prepareRun(db, {
      executionArn: sfnArn(pending.id),
      input: { trigger: "manual", executionId: pending.id },
    });
    const [row] = await rows();
    expect(row).toMatchObject({
      id: pending.id,
      status: "RUNNING",
      sfnExecutionArn: sfnArn(pending.id),
    });
    expect(state).toMatchObject({
      executionId: pending.id,
      action: "run",
      timeoutSeconds: 60,
      lambda: {
        payload: { context: { trigger: "manual", scheduledAt: null } },
      },
    });
    expect(state.lambda?.payload.input).toEqual({ day: "2026-10-23" });
  });

  test("are skipped when the execution is no longer pending", async () => {
    const job = await insertJob(db, "ingest");
    const stopped = await insertExecution(db, job.id, { status: "ABORTED" });
    const state = await prepareRun(db, {
      executionArn: sfnArn(stopped.id),
      input: { trigger: "manual", executionId: stopped.id },
    });
    expect(state).toEqual({ executionId: stopped.id, action: "skip" });
    expect((await rows())[0]?.status).toBe("ABORTED");
  });

  test("fail when the execution does not exist", async () => {
    const id = crypto.randomUUID();
    await expect(
      prepareRun(db, { executionArn: sfnArn(id), input: { trigger: "pipeline", executionId: id } }),
    ).rejects.toThrow(`execution ${id} does not exist`);
  });
});

describe("concurrency", () => {
  const claim = async (id: string) =>
    prepareRun(db, { executionArn: sfnArn(id), input: { trigger: "manual", executionId: id } });

  test("skip records SKIPPED when the job already runs max executions", async () => {
    const job = await insertJob(db, "ingest", { concurrency: { policy: "skip", max: 2 } });
    await insertExecution(db, job.id, { status: "RUNNING" });
    const second = await insertExecution(db, job.id);
    expect((await claim(second.id)).action).toBe("run");

    const third = await insertExecution(db, job.id);
    expect(await claim(third.id)).toEqual({ executionId: third.id, action: "skip" });
    const [row] = await db.select().from(executions).where(eq(executions.id, third.id));
    expect(row).toMatchObject({
      status: "SKIPPED",
      error: {
        error: "ConcurrencyLimit",
        cause: '2 execution(s) of "ingest" running (max 2)',
      },
    });
    expect(row?.finishedAt).toBeInstanceOf(Date);
  });

  test("skip does not count other jobs or finished executions", async () => {
    const job = await insertJob(db, "ingest", { concurrency: { policy: "skip", max: 1 } });
    const other = await insertJob(db, "other");
    await insertExecution(db, other.id, { status: "RUNNING" });
    await insertExecution(db, job.id, { status: "SUCCEEDED" });
    const next = await insertExecution(db, job.id);
    expect((await claim(next.id)).action).toBe("run");
  });

  test("allow runs regardless of what is running", async () => {
    const job = await insertJob(db, "ingest", { concurrency: { policy: "allow", max: 1 } });
    await insertExecution(db, job.id, { status: "RUNNING" });
    const next = await insertExecution(db, job.id);
    expect((await claim(next.id)).action).toBe("run");
  });
});

describe("queue", () => {
  const claim = async (id: string) =>
    prepareRun(db, { executionArn: sfnArn(id), input: { trigger: "manual", executionId: id } });
  const row = async (id: string) =>
    (await db.select().from(executions).where(eq(executions.id, id)))[0];
  const queueJob = (maxWaitSeconds = 3600) =>
    insertJob(db, "ingest", { concurrency: { policy: "queue", max: 1, maxWaitSeconds } });

  test("waits for a slot while the job runs max executions, then runs", async () => {
    const job = await queueJob();
    const running = await insertExecution(db, job.id, { status: "RUNNING" });
    const next = await insertExecution(db, job.id);
    expect(await claim(next.id)).toEqual({
      executionId: next.id,
      action: "wait",
      waitSeconds: QUEUE_POLL_SECONDS,
    });
    const waiting = await row(next.id);
    expect(waiting).toMatchObject({
      status: "PENDING",
      sfnExecutionArn: sfnArn(next.id),
      startedAt: null,
    });
    expect(waiting?.queuedAt).toBeInstanceOf(Date);

    // Prepared again after the wait: still no slot, and still queued since the first time.
    expect((await claim(next.id)).action).toBe("wait");
    expect((await row(next.id))?.queuedAt).toEqual(waiting?.queuedAt);

    await db.update(executions).set({ status: "SUCCEEDED" }).where(eq(executions.id, running.id));
    expect((await claim(next.id)).action).toBe("run");
    expect(await row(next.id)).toMatchObject({
      status: "RUNNING",
      queuedAt: waiting?.queuedAt,
      startedAt: expect.any(Date),
    });
  });

  test("gives a free slot to the execution that has waited longest", async () => {
    const job = await queueJob();
    const running = await insertExecution(db, job.id, { status: "RUNNING" });
    const older = await insertExecution(db, job.id);
    const newer = await insertExecution(db, job.id);
    await claim(older.id);
    await claim(newer.id);
    await db
      .update(executions)
      .set({ queuedAt: new Date(Date.now() - 60_000) })
      .where(eq(executions.id, older.id));
    await db.update(executions).set({ status: "SUCCEEDED" }).where(eq(executions.id, running.id));

    // The newer one comes back first, but the older one is ahead of it.
    expect((await claim(newer.id)).action).toBe("wait");
    expect((await claim(older.id)).action).toBe("run");
    // A new arrival queues behind both.
    const arrival = await insertExecution(db, job.id);
    expect((await claim(arrival.id)).action).toBe("wait");
  });

  test("skips executions that waited longer than maxWaitSeconds", async () => {
    const job = await queueJob(60);
    await insertExecution(db, job.id, { status: "RUNNING" });
    const next = await insertExecution(db, job.id);
    await claim(next.id);
    await db
      .update(executions)
      .set({ queuedAt: new Date(Date.now() - 61_000) })
      .where(eq(executions.id, next.id));
    expect(await claim(next.id)).toEqual({ executionId: next.id, action: "skip" });
    expect(await row(next.id)).toMatchObject({
      status: "SKIPPED",
      error: {
        error: "QueueTimeout",
        cause: 'waited 60s for a slot; 1 execution(s) of "ingest" running (max 1)',
      },
      finishedAt: expect.any(Date),
    });
  });

  test("queues scheduled runs too, finding them by their workflow when prepared again", async () => {
    const job = await queueJob();
    const schedule = await insertSchedule(db, job.id);
    await insertExecution(db, job.id, { status: "RUNNING" });
    const input = { trigger: "scheduled", jobId: job.id, scheduleId: schedule.id };
    const first = await prepareRun(db, { executionArn: sfnArn("s1"), input });
    expect(first.action).toBe("wait");
    const again = await prepareRun(db, { executionArn: sfnArn("s1"), input });
    expect(again).toEqual(first);
    const rows = await db.select().from(executions).where(eq(executions.scheduleId, schedule.id));
    expect(rows).toHaveLength(1);
  });
});

describe("ECS jobs", () => {
  test("hand the task settings and the payload as environment variables", async () => {
    const job = await insertJob(db, "batch", ecsJob());
    const pending = await insertExecution(db, job.id, { override: { input: { n: 1 } } });
    const state = await prepareRun(db, {
      executionArn: sfnArn(pending.id),
      input: { trigger: "manual", executionId: pending.id },
    });
    expect(state).toEqual({
      executionId: pending.id,
      action: "run",
      runner: "ecs",
      timeoutSeconds: 600,
      attempt: 1,
      ecs: {
        cluster: CLUSTER,
        taskDefinition: TASK_DEFINITION,
        container: "app",
        subnets: ["subnet-0a"],
        securityGroups: ["sg-0a"],
        assignPublicIp: "DISABLED",
        group: `job-jockey:${pending.id}`,
        environment: [
          { Name: "JOB_INPUT", Value: expect.any(String) },
          { Name: "JOB_EXECUTION_ID", Value: pending.id },
          { Name: "JOB_NAME", Value: "batch" },
          { Name: "JOB_TRIGGER", Value: "manual" },
          { Name: "JOB_SCHEDULED_AT", Value: "" },
          { Name: "JOB_ATTEMPT", Value: "1" },
          { Name: "JOB_PIPELINE_RUN_ID", Value: "" },
          { Name: "JOB_PIPELINE_NODE_ID", Value: "" },
          {
            Name: "TRACEPARENT",
            Value: traceparentOf(attemptSpanContext({ id: pending.id, pipelineRunId: null }, 1)),
          },
        ],
      },
    });
    expect(JSON.parse(state.ecs?.environment[0]?.Value as string)).toEqual({ n: 1 });
    expect((await rows())[0]?.jobSnapshot).toMatchObject({ runner: "ecs", logGroup: null });
  });

  test("use the job's log group and public IP setting when given", async () => {
    const job = await insertJob(
      db,
      "batch",
      ecsJob({
        target: { ...(ecsJob().target as object), assignPublicIp: true },
        logConfig: { logGroup: "/ecs/batch" },
      }),
    );
    const pending = await insertExecution(db, job.id);
    const state = await prepareRun(db, {
      executionArn: sfnArn(pending.id),
      input: { trigger: "manual", executionId: pending.id },
    });
    expect(state.ecs?.assignPublicIp).toBe("ENABLED");
    expect((await rows())[0]?.jobSnapshot).toMatchObject({ logGroup: "/ecs/batch" });
  });
});

test("Lambda jobs may set their own log group", async () => {
  const job = await insertJob(db, "ingest", { logConfig: { logGroup: "/custom/ingest" } });
  const pending = await insertExecution(db, job.id);
  await prepareRun(db, {
    executionArn: sfnArn(pending.id),
    input: { trigger: "manual", executionId: pending.id },
  });
  expect((await rows())[0]?.jobSnapshot).toMatchObject({ logGroup: "/custom/ingest" });
});
