import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { Db } from "../src/db/client.ts";
import { executions } from "../src/db/schema.ts";
import { finishAttempt, retryDelaySeconds } from "../src/executions/attempts.ts";
import type { RunState } from "../src/executions/model.ts";
import { prepareRun } from "../src/executions/prepare.ts";
import { createTestDb } from "../src/testing/db.ts";
import { ecsJob, insertExecution, insertJob, sfnArn } from "./support/executions.ts";

let db: Db;
let close: () => Promise<void>;

beforeEach(async () => {
  ({ db, close } = await createTestDb());
});
afterEach(async () => {
  await close();
});

const NOW = new Date("2026-10-24T03:00:00Z");

async function started(overrides: Parameters<typeof insertJob>[2] = {}) {
  const job = await insertJob(db, "ingest", overrides);
  const pending = await insertExecution(db, job.id);
  const state = await prepareRun(db, {
    executionArn: sfnArn(pending.id),
    input: { trigger: "manual", executionId: pending.id },
  });
  return state;
}

const row = async (id: string) =>
  (await db.select().from(executions).where(eq(executions.id, id)))[0];

const timeout = { Error: "States.Timeout", Cause: "timed out" };
const failure = { Error: "Runtime.HandlerError", Cause: '{"errorMessage":"boom"}' };

describe("Lambda jobs", () => {
  test("a successful attempt finishes the execution with the job's output", async () => {
    const state = await started();
    const next = await finishAttempt(
      db,
      {
        ...state,
        timing: { attemptStartedAt: "2026-10-24T02:59:00.000Z" },
        result: { Payload: { ok: true }, SdkResponseMetadata: { RequestId: "req-1" } },
      },
      NOW,
    );
    expect(next).toEqual({ executionId: state.executionId, action: "run", outcome: "succeeded" });
    expect(await row(state.executionId)).toMatchObject({
      status: "SUCCEEDED",
      output: { ok: true },
      error: null,
      finishedAt: NOW,
      attempts: [
        {
          attempt: 1,
          status: "SUCCEEDED",
          startedAt: "2026-10-24T02:59:00.000Z",
          finishedAt: NOW.toISOString(),
          error: null,
          requestId: "req-1",
          taskArn: null,
        },
      ],
    });
  });

  test("without a RequestId (MiniStack) or output, still succeeds", async () => {
    const state = await started();
    await finishAttempt(db, { ...state, result: { StatusCode: 200 } }, NOW);
    const r = await row(state.executionId);
    expect(r?.output).toBeNull();
    expect(r?.attempts).toMatchObject([
      { requestId: null, startedAt: r?.startedAt?.toISOString() },
    ]);
  });

  test("failed attempts are retried with backoff, then the execution fails", async () => {
    const state = await started({ retry: { maxAttempts: 2, intervalSeconds: 10, backoffRate: 3 } });

    const first = await finishAttempt(db, { ...state, failure }, NOW);
    expect(first).toMatchObject({ outcome: "retry", waitSeconds: 10, attempt: 2, action: "run" });
    expect(first.lambda?.payload.context.attempt).toBe(2);
    expect((await row(state.executionId))?.status).toBe("RUNNING");

    const second = await finishAttempt(db, { ...first, failure: timeout }, NOW);
    expect(second).toMatchObject({ outcome: "retry", waitSeconds: 30, attempt: 3 });

    const third = await finishAttempt(db, { ...second, failure }, NOW);
    expect(third).toEqual({
      executionId: state.executionId,
      action: "run",
      outcome: "failed",
      error: "Runtime.HandlerError",
      cause: '{"errorMessage":"boom"}',
    });
    const r = await row(state.executionId);
    expect(r).toMatchObject({
      status: "FAILED",
      error: { error: "Runtime.HandlerError", cause: '{"errorMessage":"boom"}' },
      finishedAt: NOW,
    });
    expect(((r?.attempts ?? []) as { status: string }[]).map((a) => a.status)).toEqual([
      "FAILED",
      "TIMED_OUT",
      "FAILED",
    ]);
  });

  test("a timed out last attempt ends as TIMED_OUT", async () => {
    const state = await started();
    const next = await finishAttempt(db, { ...state, failure: timeout }, NOW);
    expect(next).toMatchObject({ outcome: "failed", error: "States.Timeout", cause: "timed out" });
    expect((await row(state.executionId))?.status).toBe("TIMED_OUT");
  });

  test("a failure without details still fails", async () => {
    const state = await started();
    const next = await finishAttempt(db, { ...state, failure: {} }, NOW);
    expect(next).toMatchObject({ outcome: "failed", error: "States.TaskFailed" });
    expect((await row(state.executionId))?.error).toEqual({
      error: "States.TaskFailed",
      cause: null,
    });
  });

  test("a retried step returns the same decision without recording twice", async () => {
    const state = await started({ retry: { maxAttempts: 1, intervalSeconds: 5, backoffRate: 2 } });
    const event = { ...state, failure };
    const first = await finishAttempt(db, event, NOW);
    expect(await finishAttempt(db, event, NOW)).toEqual(first);
    expect((await row(state.executionId))?.attempts).toHaveLength(1);

    const done = { ...first, result: { Payload: 1 } };
    const succeeded = await finishAttempt(db, done, NOW);
    expect(await finishAttempt(db, done, NOW)).toEqual(succeeded);
    expect(succeeded.outcome).toBe("succeeded");
  });

  test("an execution that something else finished is not changed", async () => {
    const state = await started();
    await db
      .update(executions)
      .set({
        status: "ABORTED",
        error: { error: "Execution.Stopped", cause: "stopped by user:bob" },
      })
      .where(eq(executions.id, state.executionId));
    expect(await finishAttempt(db, { ...state, result: {} }, NOW)).toMatchObject({
      outcome: "failed",
      error: "Execution.Stopped",
      cause: "stopped by user:bob",
    });

    await db.update(executions).set({ error: null }).where(eq(executions.id, state.executionId));
    expect(await finishAttempt(db, { ...state, result: {} }, NOW)).toMatchObject({
      outcome: "failed",
      error: "Execution.ABORTED",
      cause: "execution is ABORTED",
    });
    expect((await row(state.executionId))?.attempts).toEqual([]);
  });

  test("large outputs and causes are truncated", async () => {
    const state = await started({ retry: { maxAttempts: 1, intervalSeconds: 1, backoffRate: 1 } });
    const first = await finishAttempt(
      db,
      { ...state, failure: { Error: "E", Cause: "x".repeat(40_000) } },
      NOW,
    );
    const attempts = (await row(state.executionId))?.attempts ?? [];
    const cause = (attempts as { error: { cause: string } }[])[0]?.error.cause;
    expect(cause).toHaveLength(32_001);
    await finishAttempt(db, { ...first, result: { Payload: "y".repeat(70_000) } }, NOW);
    expect((await row(state.executionId))?.output).toEqual({ truncated: true, bytes: 70_002 });
  });

  test("fails for an unknown execution", async () => {
    const id = crypto.randomUUID();
    await expect(
      finishAttempt(db, { executionId: id, action: "run", attempt: 1 } as RunState),
    ).rejects.toThrow(`execution ${id} does not exist`);
  });
});

describe("ECS jobs", () => {
  const taskArn = "arn:aws:ecs:ap-northeast-1:123456789012:task/jobs/abc123";

  test("succeed when the job container exits with 0, recording the task", async () => {
    const state = await started(ecsJob());
    const next = await finishAttempt(
      db,
      { ...state, result: { TaskArn: taskArn, Containers: [{ Name: "app", ExitCode: 0 }] } },
      NOW,
    );
    expect(next.outcome).toBe("succeeded");
    expect((await row(state.executionId))?.attempts).toMatchObject([
      { taskArn, status: "SUCCEEDED" },
    ]);
  });

  test("read MiniStack's DescribeTasks-shaped result like the Task that AWS returns", async () => {
    const state = await started(
      ecsJob({ retry: { maxAttempts: 1, intervalSeconds: 1, backoffRate: 1 } }),
    );
    const describeTasks = (exitCode: number) => ({
      tasks: [
        {
          taskArn,
          stoppedReason: "Essential container exited",
          containers: [
            { name: "sidecar", exitCode: 0 },
            { name: "app", exitCode },
          ],
        },
      ],
    });
    const first = await finishAttempt(db, { ...state, result: describeTasks(1) }, NOW);
    expect(first).toMatchObject({ outcome: "retry", attempt: 2 });
    const second = await finishAttempt(db, { ...first, result: describeTasks(0) }, NOW);
    expect(second).toMatchObject({ outcome: "succeeded" });
    expect((await row(state.executionId))?.attempts).toMatchObject([
      { error: { cause: 'container "app" exited with 1: Essential container exited' }, taskArn },
      { status: "SUCCEEDED", taskArn },
    ]);
  });

  test("fail when the job container exits with another code, or has no exit code", async () => {
    const state = await started(
      ecsJob({ retry: { maxAttempts: 1, intervalSeconds: 1, backoffRate: 1 } }),
    );
    const first = await finishAttempt(
      db,
      {
        ...state,
        result: {
          TaskArn: taskArn,
          Containers: [
            { Name: "sidecar", ExitCode: 0 },
            { Name: "app", ExitCode: 3, Reason: "OutOfMemoryError" },
          ],
        },
      },
      NOW,
    );
    expect(first).toMatchObject({ outcome: "retry", attempt: 2 });
    expect(first.ecs?.environment.find((e) => e.Name === "JOB_ATTEMPT")?.Value).toBe("2");

    const second = await finishAttempt(
      db,
      { ...first, result: { TaskArn: taskArn, StoppedReason: "Essential container exited" } },
      NOW,
    );
    expect(second).toMatchObject({
      outcome: "failed",
      error: "Job.NonZeroExit",
      cause: 'container "app" exited with no exit code: Essential container exited',
    });
    expect((await row(state.executionId))?.attempts).toMatchObject([
      { error: { cause: 'container "app" exited with 3: OutOfMemoryError' }, taskArn },
      { taskArn },
    ]);
  });

  test("take the task from the cause of a failed state", async () => {
    const state = await started(ecsJob());
    await finishAttempt(
      db,
      {
        ...state,
        failure: { Error: "States.TaskFailed", Cause: JSON.stringify({ TaskArn: taskArn }) },
      },
      NOW,
    );
    expect((await row(state.executionId))?.attempts).toMatchObject([{ taskArn, status: "FAILED" }]);
  });

  test("a cause that is not JSON has no task", async () => {
    const state = await started(ecsJob());
    await finishAttempt(db, { ...state, failure: { Error: "E", Cause: "not json" } }, NOW);
    expect((await row(state.executionId))?.attempts).toMatchObject([{ taskArn: null }]);
  });
});

test("retryDelaySeconds grows by the backoff rate", () => {
  const retry = { maxAttempts: 5, intervalSeconds: 30, backoffRate: 1.5 };
  expect([1, 2, 3].map((n) => retryDelaySeconds(retry, n))).toEqual([30, 45, 68]);
});
