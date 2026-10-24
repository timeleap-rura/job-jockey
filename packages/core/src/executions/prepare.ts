// The Prepare step of the job-runner state machine: resolves the job, applies the concurrency
// policy and records the execution (docs/design.md §2.3, §2.4).
import { and, count, eq, ne } from "drizzle-orm";
import type { Tx } from "../config/repository.ts";
import type { Db } from "../db/client.ts";
import { executions, jobs, pipelineRuns, schedules } from "../db/schema.ts";
import type { PipelineSnapshot } from "../pipelines/model.ts";
import type { Attempt, JobPayload, JobSnapshot, RunOverride, RunState } from "./model.ts";
import { runnerInputSchema } from "./model.ts";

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
      startedBy: row.id,
      environment: [
        { Name: "JOB_INPUT", Value: JSON.stringify(payload.input) },
        { Name: "JOB_EXECUTION_ID", Value: payload.context.executionId },
        { Name: "JOB_NAME", Value: payload.context.jobName },
        { Name: "JOB_TRIGGER", Value: payload.context.trigger },
        { Name: "JOB_SCHEDULED_AT", Value: payload.context.scheduledAt ?? "" },
        { Name: "JOB_ATTEMPT", Value: String(attempt) },
        { Name: "JOB_PIPELINE_RUN_ID", Value: payload.context.pipelineRunId ?? "" },
        { Name: "JOB_PIPELINE_NODE_ID", Value: payload.context.nodeId ?? "" },
      ],
    },
  };
}

const nextAttempt = (row: ExecutionRow) => (row.attempts as Attempt[]).length + 1;

export async function prepareRun(db: Db, event: PrepareEvent): Promise<RunState> {
  const parsed = runnerInputSchema.safeParse(event.input);
  if (!parsed.success) throw new Error(`invalid job-runner input: ${parsed.error.message}`);
  const input = parsed.data;

  return db.transaction(async (tx) => {
    // Step Functions retries this step on errors, so an execution that was already prepared is
    // returned as it is.
    const [prepared] = await tx
      .select()
      .from(executions)
      .where(eq(executions.sfnExecutionArn, event.executionArn));
    if (prepared && prepared.status !== "PENDING") {
      return runStateFor(prepared, nextAttempt(prepared));
    }

    let claimed: ExecutionRow | undefined;
    if (input.trigger !== "scheduled") {
      [claimed] = await tx
        .select()
        .from(executions)
        .where(eq(executions.id, input.executionId))
        .for("update");
      if (!claimed) throw new Error(`execution ${input.executionId} does not exist`);
      // Stopped before it started, for example.
      if (claimed.status !== "PENDING") return runStateFor(claimed, nextAttempt(claimed));
    }

    const jobId = claimed?.jobId ?? (input as { jobId: string }).jobId;
    const job = await lockJob(tx, jobId);
    let scheduleInput: Record<string, unknown> = {};
    if (input.trigger === "scheduled") {
      const [schedule] = await tx
        .select()
        .from(schedules)
        .where(eq(schedules.id, input.scheduleId));
      if (!schedule) throw new Error(`schedule ${input.scheduleId} does not exist`);
      scheduleInput = schedule.input as Record<string, unknown>;
    } else if (claimed?.pipelineRunId) {
      scheduleInput = await nodeInput(tx, claimed.pipelineRunId, claimed.nodeId);
    }
    const snapshot = buildSnapshot(job, scheduleInput, (claimed?.override as RunOverride) ?? null);

    const concurrency = job.concurrency as { policy: "allow" | "skip"; max: number };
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
    const skip = concurrency.policy === "skip" && runningCount >= concurrency.max;

    const now = new Date();
    const values = {
      sfnExecutionArn: event.executionArn,
      status: skip ? ("SKIPPED" as const) : ("RUNNING" as const),
      jobSnapshot: snapshot,
      startedAt: now,
      finishedAt: skip ? now : null,
      error: skip
        ? {
            error: "ConcurrencyLimit",
            cause: `${runningCount} execution(s) of "${job.name}" running (max ${concurrency.max})`,
          }
        : null,
      updatedAt: now,
    };
    const [row] = claimed
      ? await tx.update(executions).set(values).where(eq(executions.id, claimed.id)).returning()
      : await tx
          .insert(executions)
          .values({
            ...values,
            jobId: job.id,
            scheduleId: (input as { scheduleId: string }).scheduleId,
            trigger: "scheduled",
            triggeredBy: "scheduler",
            // EventBridge Scheduler fills in <aws.scheduler.scheduled-time>; MiniStack leaves it as
            // is (docs/design.md §2.9), and then the workflow's start time stands in.
            scheduledAt:
              parseDate((input as { scheduledAt?: string }).scheduledAt) ??
              parseDate(event.executionStartedAt),
          })
          .returning();
    return runStateFor(row as ExecutionRow, 1);
  });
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
