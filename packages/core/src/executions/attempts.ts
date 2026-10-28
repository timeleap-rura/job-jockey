// The step of the job-runner state machine after each attempt of the job: records the attempt and
// decides whether the execution succeeded, is retried, or failed. Retries live here rather than in
// the state machine's Retry, because their settings differ per job.
import { and, eq } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { executions } from "../db/schema.ts";
import { attemptSpanContext, executionSpanContext, recordSpan } from "../telemetry/spans.ts";
import type { Attempt, ExecutionErrorInfo, JobSnapshot, RunState } from "./model.ts";
import { runStateFor } from "./prepare.ts";

// What the Run states hand over: when the attempt started ($$.State.EnteredTime of the Pass state
// before it), and the Task result on success or what Catch caught.
export type FinishEvent = RunState & {
  timing?: { attemptStartedAt?: string };
  result?: unknown;
  failure?: { Error?: string; Cause?: string };
};

// Kept below the limits of Step Functions (Fail cause: 32 KiB) and of a sane database row.
const MAX_CAUSE_LENGTH = 32_000;
const MAX_OUTPUT_BYTES = 64 * 1024;

const truncate = (s: string, max: number) => (s.length > max ? `${s.slice(0, max)}…` : s);

type Result = {
  status: Attempt["status"];
  error: ExecutionErrorInfo | null;
  output: unknown;
  requestId: string | null;
  taskArn: string | null;
};

const parseJson = (s: string | undefined): unknown => {
  try {
    return s ? JSON.parse(s) : null;
  } catch {
    return null;
  }
};

const field = (value: unknown, key: string): unknown =>
  value !== null && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;

const asString = (v: unknown) => (typeof v === "string" ? v : null);

function interpret(event: FinishEvent, snapshot: JobSnapshot): Result {
  if (event.failure) return interpretFailure(event.failure);
  if (snapshot.runner === "ecs") return interpretTask(event.result, snapshot);
  return {
    status: "SUCCEEDED",
    error: null,
    output: field(event.result, "Payload") ?? null,
    // Not present in MiniStack (docs/design.md §2.9).
    requestId: asString(field(field(event.result, "SdkResponseMetadata"), "RequestId")),
    taskArn: null,
  };
}

function interpretFailure(failure: NonNullable<FinishEvent["failure"]>): Result {
  const error = failure.Error ?? "States.TaskFailed";
  const cause = failure.Cause ?? null;
  return {
    status: error === "States.Timeout" ? "TIMED_OUT" : "FAILED",
    error: { error, cause: cause && truncate(cause, MAX_CAUSE_LENGTH) },
    output: null,
    requestId: null,
    // ecs:runTask.sync puts the stopped task into the cause.
    taskArn: asString(field(parseJson(cause ?? undefined), "TaskArn")),
  };
}

// ecs:runTask.sync returns the stopped Task. MiniStack returns the DescribeTasks response instead
// ({ tasks: [...] }, in camelCase) (docs/design.md §2.9); read it as the Task.
function stoppedTask(result: unknown): unknown {
  const tasks = field(result, "tasks");
  if (!Array.isArray(tasks)) return result;
  const task = tasks[0];
  const containers = field(task, "containers");
  return {
    TaskArn: field(task, "taskArn"),
    StoppedReason: field(task, "stoppedReason"),
    Containers: (Array.isArray(containers) ? containers : []).map((c) => ({
      Name: field(c, "name"),
      ExitCode: field(c, "exitCode"),
      Reason: field(c, "reason"),
    })),
  };
}

// An ECS task that stopped: succeeded only when the job's container exited with 0.
function interpretTask(output: unknown, snapshot: Extract<JobSnapshot, { runner: "ecs" }>): Result {
  const result = stoppedTask(output);
  const taskArn = asString(field(result, "TaskArn"));
  const containers = field(result, "Containers");
  const container = Array.isArray(containers)
    ? containers.find((c) => field(c, "Name") === snapshot.target.containerName)
    : undefined;
  const exitCode = field(container, "ExitCode");
  if (exitCode === 0) {
    return { status: "SUCCEEDED", error: null, output: null, requestId: null, taskArn };
  }
  const reason = asString(field(container, "Reason")) ?? asString(field(result, "StoppedReason"));
  return {
    status: "FAILED",
    error: {
      error: "Job.NonZeroExit",
      cause: `container "${snapshot.target.containerName}" exited with ${exitCode ?? "no exit code"}${reason ? `: ${reason}` : ""}`,
    },
    output: null,
    requestId: null,
    taskArn,
  };
}

const boundedOutput = (output: unknown) => {
  const json = JSON.stringify(output ?? null);
  return Buffer.byteLength(json) > MAX_OUTPUT_BYTES
    ? { truncated: true, bytes: Buffer.byteLength(json) }
    : output;
};

export const retryDelaySeconds = (retry: JobSnapshot["retry"], failedAttempt: number) =>
  Math.round(retry.intervalSeconds * retry.backoffRate ** (failedAttempt - 1));

export async function finishAttempt(
  db: Db,
  event: FinishEvent,
  now: Date = new Date(),
): Promise<RunState> {
  const attempt = event.attempt ?? 1;
  // The transaction is tried again on conflicts (db/client.ts), so the span is recorded after it.
  const { state, trace } = await db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(executions)
      .where(eq(executions.id, event.executionId))
      .for("update");
    if (!row) throw new Error(`execution ${event.executionId} does not exist`);
    const snapshot = row.jobSnapshot as JobSnapshot;
    const attempts = row.attempts as Attempt[];

    // A retried step, or an execution that something else (a stop) already finished: decide from
    // what is recorded.
    const recorded = attempts.find((a) => a.attempt === attempt);
    if (recorded || row.status !== "RUNNING") return { state: decide(row, recorded, attempt) };

    const result = interpret(event, snapshot);
    const entry: Attempt = {
      attempt,
      status: result.status,
      startedAt: event.timing?.attemptStartedAt ?? (row.startedAt ?? now).toISOString(),
      finishedAt: now.toISOString(),
      error: result.error,
      requestId: result.requestId,
      taskArn: result.taskArn,
    };
    const retry = result.status !== "SUCCEEDED" && attempt <= snapshot.retry.maxAttempts;
    const finished = result.status === "SUCCEEDED" || !retry;
    const [updated] = await tx
      .update(executions)
      .set({
        attempts: [...attempts, entry],
        updatedAt: now,
        ...(finished
          ? {
              status: result.status,
              error: result.error,
              output: boundedOutput(result.output),
              finishedAt: now,
            }
          : {}),
      })
      .where(and(eq(executions.id, row.id), eq(executions.status, "RUNNING")))
      .returning();
    return {
      state: decide(updated ?? row, entry, attempt),
      trace: updated ? () => traceAttempt(row, snapshot, entry, now) : undefined,
    };
  });
  trace?.();
  return state;
}

// The attempt's span has the id the job received as the parent of its own spans.
function traceAttempt(
  row: typeof executions.$inferSelect,
  snapshot: JobSnapshot,
  entry: Attempt,
  now: Date,
) {
  recordSpan({
    name: "attempt",
    parent: executionSpanContext(row),
    self: attemptSpanContext(row, entry.attempt),
    start: new Date(entry.startedAt),
    end: now,
    attributes: {
      "jobjockey.job": snapshot.jobName,
      "jobjockey.attempt": entry.attempt,
      "jobjockey.runner": snapshot.runner,
      "jobjockey.outcome": entry.status,
      "aws.lambda.request_id": entry.requestId,
      "aws.ecs.task.arn": entry.taskArn,
    },
    error: entry.error,
  });
}

function decide(
  row: typeof executions.$inferSelect,
  entry: Attempt | undefined,
  attempt: number,
): RunState {
  const executionId = row.id;
  if (row.status === "SUCCEEDED") return { executionId, action: "run", outcome: "succeeded" };
  if (row.status === "RUNNING" && entry) {
    const snapshot = row.jobSnapshot as JobSnapshot;
    return {
      ...runStateFor(row, attempt + 1),
      outcome: "retry",
      waitSeconds: retryDelaySeconds(snapshot.retry, attempt),
    };
  }
  const error = (row.error as ExecutionErrorInfo | null) ?? entry?.error ?? null;
  return {
    executionId,
    action: "run",
    outcome: "failed",
    error: error?.error ?? `Execution.${row.status}`,
    cause: error?.cause ?? `execution is ${row.status}`,
  };
}
