// Final statuses from Step Functions (Execution Status Change events, and the reconciler). The
// steps inside the state machine record most outcomes themselves; this covers what they cannot:
// stops (ABORTED), state machine timeouts, and failures before or outside those steps.
import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { executions, jobs, schedules } from "../db/schema.ts";
import { type ExecutionStatus, runnerInputSchema } from "./model.ts";

export type WorkflowOutcome = {
  executionArn: string;
  status: string;
  input: string | null;
  stopDate: Date | null;
  error: string | null;
  cause: string | null;
};

export type RecordedOutcome = {
  executionId: string;
  status: ExecutionStatus;
  // For the trace of the execution (docs/design.md §2.11).
  pipelineRunId: string | null;
  // false when the execution already had a final status (recorded by the state machine's steps).
  changed: boolean;
};

const FINAL: Record<string, ExecutionStatus> = {
  SUCCEEDED: "SUCCEEDED",
  FAILED: "FAILED",
  TIMED_OUT: "TIMED_OUT",
  ABORTED: "ABORTED",
};

const parseInput = (input: string | null) => {
  try {
    const parsed = runnerInputSchema.safeParse(JSON.parse(input ?? "null"));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
};

// Returns null when the workflow is not finished, or is not one of ours.
export async function recordWorkflowOutcome(
  db: Db,
  outcome: WorkflowOutcome,
  now: Date = new Date(),
): Promise<RecordedOutcome | null> {
  const status = FINAL[outcome.status];
  if (!status) return null;
  const input = parseInput(outcome.input);
  const finishedAt = outcome.stopDate ?? now;
  const error =
    status === "SUCCEEDED" || (!outcome.error && !outcome.cause)
      ? null
      : { error: outcome.error ?? `Execution.${status}`, cause: outcome.cause };

  return db.transaction(async (tx) => {
    let [row] = await tx
      .select()
      .from(executions)
      .where(eq(executions.sfnExecutionArn, outcome.executionArn))
      .for("update");
    if (!row && input && input.trigger !== "scheduled") {
      [row] = await tx
        .select()
        .from(executions)
        .where(eq(executions.id, input.executionId))
        .for("update");
    }

    if (!row) {
      // The run failed before Prepare recorded it (for example its job was deleted).
      if (input?.trigger !== "scheduled") return null;
      const [job] = await tx.select({ id: jobs.id }).from(jobs).where(eq(jobs.id, input.jobId));
      if (!job) return null;
      const [schedule] = await tx
        .select({ id: schedules.id })
        .from(schedules)
        .where(eq(schedules.id, input.scheduleId));
      const scheduledAt = input.scheduledAt ? new Date(input.scheduledAt) : null;
      const [inserted] = await tx
        .insert(executions)
        .values({
          jobId: job.id,
          scheduleId: schedule?.id ?? null,
          trigger: "scheduled",
          triggeredBy: "scheduler",
          sfnExecutionArn: outcome.executionArn,
          status,
          error,
          scheduledAt: scheduledAt && !Number.isNaN(scheduledAt.getTime()) ? scheduledAt : null,
          finishedAt,
        })
        .returning({ id: executions.id });
      return {
        executionId: (inserted as { id: string }).id,
        status,
        pipelineRunId: null,
        changed: true,
      };
    }

    const [updated] = await tx
      .update(executions)
      .set({
        status,
        error,
        finishedAt,
        sfnExecutionArn: row.sfnExecutionArn ?? outcome.executionArn,
        updatedAt: now,
      })
      .where(and(eq(executions.id, row.id), inArray(executions.status, ["PENDING", "RUNNING"])))
      .returning({ id: executions.id });
    const pipelineRunId = row.pipelineRunId;
    return updated
      ? { executionId: row.id, status, pipelineRunId, changed: true }
      : { executionId: row.id, status: row.status, pipelineRunId, changed: false };
  });
}
