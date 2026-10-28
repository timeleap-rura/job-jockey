// The Prepare step of the job-runner state machine: resolves the job, applies the concurrency
// policy and records the execution (docs/design.md §2.3, §2.4).
import { and, count, eq, isNotNull, ne, sql } from "drizzle-orm";
import type { Concurrency } from "../config/model.ts";
import type { Tx } from "../config/repository.ts";
import { DEFAULT_MAX_WAIT_SECONDS } from "../config/schema.ts";
import type { Db } from "../db/client.ts";
import { executions, jobs, pipelineRuns, schedules } from "../db/schema.ts";
import type { PipelineSnapshot } from "../pipelines/model.ts";
import {
  attemptSpanContext,
  executionSpanContext,
  recordSpan,
  traceparentOf,
} from "../telemetry/spans.ts";
import type {
  Attempt,
  JobPayload,
  JobSnapshot,
  RunnerInput,
  RunOverride,
  RunState,
} from "./model.ts";
import { ecsTaskGroup, runnerInputSchema } from "./model.ts";

type JobRow = typeof jobs.$inferSelect;
type ExecutionRow = typeof executions.$inferSelect;

export type PrepareEvent = {
  input: unknown;
  executionArn: string;
  // When the workflow started; the scheduled time of a run whose schedule did not pass one.
  executionStartedAt?: string;
};

const functionNameOf = (functionArn: string) => functionArn.split(":")[6] as string;

export function buildSnapshot(
  job: JobRow,
  scheduleInput: Record<string, unknown>,
  override: RunOverride | null,
): JobSnapshot {
  const logConfig = job.logConfig as { logGroup: string } | null;
  const common = {
    jobName: job.name,
    // Shallow merges: a schedule's input, then a manual run's override, win over the job's input.
    input: {
      ...(job.defaultInput as Record<string, unknown>),
      ...scheduleInput,
      ...(override?.input ?? {}),
    },
    timeoutSeconds: override?.timeoutSeconds ?? job.timeoutSec,
    retry: job.retry as JobSnapshot["retry"],
  };
  if (job.runner === "lambda") {
    const target = job.target as JobSnapshot["target"] & { functionArn: string };
    return {
      ...common,
      runner: "lambda",
      target,
      logGroup: logConfig?.logGroup ?? `/aws/lambda/${functionNameOf(target.functionArn)}`,
    };
  }
  return {
    ...common,
    runner: "ecs",
    target: job.target as Extract<JobSnapshot, { runner: "ecs" }>["target"],
    logGroup: logConfig?.logGroup ?? null,
  };
}

const payloadFor = (row: ExecutionRow, snapshot: JobSnapshot, attempt: number): JobPayload => ({
  input: snapshot.input,
  context: {
    executionId: row.id,
    jobName: snapshot.jobName,
    trigger: row.trigger,
    scheduledAt: row.scheduledAt?.toISOString() ?? null,
    attempt,
    pipelineRunId: row.pipelineRunId,
    nodeId: row.nodeId,
    // The parent of the job's own spans (docs/design.md §2.11).
    traceparent: traceparentOf(attemptSpanContext(row, attempt)),
  },
});

// The state machine state that runs `attempt` of the execution.
export function runStateFor(row: ExecutionRow, attempt: number): RunState {
  const snapshot = row.jobSnapshot as JobSnapshot | null;
  if (row.status !== "RUNNING" || !snapshot) return { executionId: row.id, action: "skip" };
  const payload = payloadFor(row, snapshot, attempt);
  const base = {
    executionId: row.id,
    action: "run" as const,
    timeoutSeconds: snapshot.timeoutSeconds,
    attempt,
  };
  if (snapshot.runner === "lambda") {
    return {
      ...base,
      runner: "lambda",
      lambda: { functionArn: snapshot.target.functionArn, payload },
    };
  }
  const { target } = snapshot;
  return {
    ...base,
    runner: "ecs",
    ecs: {
      cluster: target.clusterArn,
      taskDefinition: target.taskDefinitionArn,
      container: target.containerName,
      subnets: target.subnets,
      securityGroups: target.securityGroups,
      assignPublicIp: target.assignPublicIp ? "ENABLED" : "DISABLED",
      group: ecsTaskGroup(row.id),
      environment: [
        { Name: "JOB_INPUT", Value: JSON.stringify(payload.input) },
        { Name: "JOB_EXECUTION_ID", Value: payload.context.executionId },
        { Name: "JOB_NAME", Value: payload.context.jobName },
        { Name: "JOB_TRIGGER", Value: payload.context.trigger },
        { Name: "JOB_SCHEDULED_AT", Value: payload.context.scheduledAt ?? "" },
        { Name: "JOB_ATTEMPT", Value: String(attempt) },
        { Name: "JOB_PIPELINE_RUN_ID", Value: payload.context.pipelineRunId ?? "" },
        { Name: "JOB_PIPELINE_NODE_ID", Value: payload.context.nodeId ?? "" },
        { Name: "TRACEPARENT", Value: payload.context.traceparent },
      ],
    },
  };
}

const nextAttempt = (row: ExecutionRow) => (row.attempts as Attempt[]).length + 1;

export async function prepareRun(db: Db, event: PrepareEvent): Promise<RunState> {
  const began = new Date();
  const parsed = runnerInputSchema.safeParse(event.input);
  if (!parsed.success) throw new Error(`invalid job-runner input: ${parsed.error.message}`);
  const input = parsed.data;

  // The transaction is tried again on conflicts (db/client.ts), so the spans are recorded after it.
  const { state, trace } = await db.transaction(async (tx) => {
    // Step Functions retries this step on errors, so an execution that was already prepared is
    // returned as it is. A queued one (still PENDING) comes back here after each wait.
    const [prepared] = await tx
      .select()
      .from(executions)
      .where(eq(executions.sfnExecutionArn, event.executionArn));
    if (prepared && prepared.status !== "PENDING") {
      return { state: runStateFor(prepared, nextAttempt(prepared)) };
    }

    const claimId = prepared?.id ?? (input.trigger !== "scheduled" ? input.executionId : undefined);
    const claimed = claimId ? await claim(tx, claimId) : undefined;
    // Stopped before it started, for example.
    if (claimed && claimed.status !== "PENDING") {
      return { state: runStateFor(claimed, nextAttempt(claimed)) };
    }

    const jobId = claimed?.jobId ?? (input as { jobId: string }).jobId;
    const locking = Date.now();
    const job = await lockJob(tx, jobId);
    const lockWaitMs = Date.now() - locking;
    const scheduleInput = await inputFor(tx, input, claimed);
    const snapshot = buildSnapshot(job, scheduleInput, (claimed?.override as RunOverride) ?? null);

    const now = new Date();
    const decision = await decide(tx, job, job.concurrency as Concurrency, claimed, now);
    const values = executionValues(event, snapshot, decision, claimed, now);
    const row = claimed
      ? await updateExecution(tx, claimed.id, values)
      : await insertExecution(tx, values, job, input, event);
    const trace = () => tracePrepare(row, claimed, decision, { began, lockWaitMs });
    if (decision.action === "wait") {
      return {
        state: { executionId: row.id, action: "wait", waitSeconds: QUEUE_POLL_SECONDS } as const,
        trace,
      };
    }
    return { state: runStateFor(row, 1), trace };
  });
  trace?.();
  return state;
}

async function claim(tx: Tx, executionId: string): Promise<ExecutionRow> {
  const [claimed] = await tx
    .select()
    .from(executions)
    .where(eq(executions.id, executionId))
    .for("update");
  if (!claimed) throw new Error(`execution ${executionId} does not exist`);
  return claimed;
}

// The input that goes over the job's: the schedule's, or the pipeline node's.
async function inputFor(
  tx: Tx,
  input: RunnerInput,
  claimed: ExecutionRow | undefined,
): Promise<Record<string, unknown>> {
  if (input.trigger === "scheduled") {
    const [schedule] = await tx.select().from(schedules).where(eq(schedules.id, input.scheduleId));
    if (!schedule) throw new Error(`schedule ${input.scheduleId} does not exist`);
    return schedule.input as Record<string, unknown>;
  }
  if (claimed?.pipelineRunId) return nodeInput(tx, claimed.pipelineRunId, claimed.nodeId);
  return {};
}

const STATUS_OF = { run: "RUNNING", skip: "SKIPPED", wait: "PENDING" } as const;

function executionValues(
  event: PrepareEvent,
  snapshot: JobSnapshot,
  decision: Decision,
  claimed: ExecutionRow | undefined,
  now: Date,
) {
  const waiting = decision.action === "wait";
  return {
    sfnExecutionArn: event.executionArn,
    status: STATUS_OF[decision.action],
    jobSnapshot: snapshot,
    queuedAt: claimed?.queuedAt ?? (waiting ? now : null),
    startedAt: waiting ? null : now,
    finishedAt: decision.action === "skip" ? now : null,
    error: decision.action === "skip" ? decision.error : null,
    updatedAt: now,
  };
}

type ExecutionValues = ReturnType<typeof executionValues>;

async function updateExecution(tx: Tx, id: string, values: ExecutionValues): Promise<ExecutionRow> {
  const [row] = await tx.update(executions).set(values).where(eq(executions.id, id)).returning();
  return row as ExecutionRow;
}

// A scheduled run's execution, recorded when it is first prepared.
async function insertExecution(
  tx: Tx,
  values: ExecutionValues,
  job: JobRow,
  input: RunnerInput,
  event: PrepareEvent,
): Promise<ExecutionRow> {
  const scheduled = input as { scheduleId: string; scheduledAt?: string };
  const [row] = await tx
    .insert(executions)
    .values({
      ...values,
      jobId: job.id,
      scheduleId: scheduled.scheduleId,
      trigger: "scheduled",
      triggeredBy: "scheduler",
      // EventBridge Scheduler fills in <aws.scheduler.scheduled-time>; MiniStack leaves it as is
      // (docs/design.md §2.9), and then the workflow's start time stands in.
      scheduledAt: parseDate(scheduled.scheduledAt) ?? parseDate(event.executionStartedAt),
    })
    .returning();
  return row as ExecutionRow;
}

// The prepare span, and the time spent in the queue once the execution leaves it.
function tracePrepare(
  row: ExecutionRow,
  claimed: ExecutionRow | undefined,
  decision: Decision,
  { began, lockWaitMs }: { began: Date; lockWaitMs: number },
) {
  const parent = executionSpanContext(row);
  const now = new Date();
  recordSpan({
    name: "prepare",
    parent,
    start: began,
    end: now,
    attributes: {
      "jobjockey.job": (row.jobSnapshot as JobSnapshot | null)?.jobName,
      "jobjockey.action": decision.action,
      "jobjockey.lock_wait_ms": lockWaitMs,
    },
    error: decision.action === "skip" ? decision.error : null,
  });
  if (claimed?.queuedAt && decision.action !== "wait") {
    recordSpan({
      name: "queue_wait",
      parent,
      start: claimed.queuedAt,
      end: now,
      attributes: { "jobjockey.action": decision.action },
      error: decision.action === "skip" ? decision.error : null,
    });
  }
}

// How often a queued execution checks for a slot (a Wait state, then Prepare again).
export const QUEUE_POLL_SECONDS = 20;

type Decision =
  | { action: "run" }
  | { action: "wait" }
  | { action: "skip"; error: { error: string; cause: string } };

// Applies the job's concurrency policy (docs/design.md §2.4) to `claimed` (or a new scheduled run),
// with the job row locked.
async function decide(
  tx: Tx,
  job: JobRow,
  concurrency: Concurrency,
  claimed: ExecutionRow | undefined,
  now: Date,
): Promise<Decision> {
  if (concurrency.policy === "allow") return { action: "run" };
  const [running] = await tx
    .select({ n: count() })
    .from(executions)
    .where(
      and(
        eq(executions.jobId, job.id),
        eq(executions.status, "RUNNING"),
        ...(claimed ? [ne(executions.id, claimed.id)] : []),
      ),
    );
  const runningCount = running?.n ?? 0;
  const limit = `${runningCount} execution(s) of "${job.name}" running (max ${concurrency.max})`;
  if (concurrency.policy === "skip") {
    return runningCount >= concurrency.max
      ? { action: "skip", error: { error: "ConcurrencyLimit", cause: limit } }
      : { action: "run" };
  }

  // queue: slots go to the executions that have waited longest.
  const [ahead] = await tx
    .select({ n: count() })
    .from(executions)
    .where(
      and(
        eq(executions.jobId, job.id),
        eq(executions.status, "PENDING"),
        isNotNull(executions.queuedAt),
        ...queuedAheadOf(claimed),
      ),
    );
  if (runningCount + (ahead?.n ?? 0) < concurrency.max) return { action: "run" };
  const queuedSince = claimed?.queuedAt ?? now;
  const maxWaitSeconds = concurrency.maxWaitSeconds ?? DEFAULT_MAX_WAIT_SECONDS;
  if (now.getTime() - queuedSince.getTime() >= maxWaitSeconds * 1000) {
    return {
      action: "skip",
      error: { error: "QueueTimeout", cause: `waited ${maxWaitSeconds}s for a slot; ${limit}` },
    };
  }
  return { action: "wait" };
}

// Narrows the queued executions to those ahead of `claimed` (all of them for a new scheduled run).
function queuedAheadOf(claimed: ExecutionRow | undefined) {
  if (!claimed) return [];
  const others = ne(executions.id, claimed.id);
  if (!claimed.queuedAt) return [others];
  return [
    others,
    sql`(${executions.queuedAt}, ${executions.id}) < (${claimed.queuedAt.toISOString()}::timestamptz, ${claimed.id}::uuid)`,
  ];
}

// Taken while counting running executions, so that runs of the same job starting at once see each
// other.
async function lockJob(tx: Tx, jobId: string): Promise<JobRow> {
  const [job] = await tx.select().from(jobs).where(eq(jobs.id, jobId)).for("update");
  if (!job) throw new Error(`job ${jobId} does not exist`);
  if (job.deletedAt) throw new Error(`job "${job.name}" has been deleted`);
  return job;
}

// A pipeline node's input: the node's own, then the run's (a pipeline schedule's input and a manual
// run's override), over the job's.
async function nodeInput(
  tx: Tx,
  pipelineRunId: string,
  nodeId: string | null,
): Promise<Record<string, unknown>> {
  const [run] = await tx
    .select({ snapshot: pipelineRuns.pipelineSnapshot })
    .from(pipelineRuns)
    .where(eq(pipelineRuns.id, pipelineRunId));
  const snapshot = run?.snapshot as PipelineSnapshot | undefined;
  const node = snapshot?.nodes.find((n) => n.id === nodeId);
  if (!snapshot || !node) {
    throw new Error(`node "${nodeId}" of pipeline run ${pipelineRunId} does not exist`);
  }
  return { ...node.input, ...snapshot.input };
}

const parseDate = (value: string | undefined) => {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};
