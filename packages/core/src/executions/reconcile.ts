// Run by the reconciler: finishes executions whose final status was missed (an Execution Status
// Change event that was lost, or an API that crashed between recording a manual run and starting
// it), by asking Step Functions. Pipeline runs are advanced afterwards (pipelines/reconcile.ts).
import { and, asc, eq, inArray, lt } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { executions } from "../db/schema.ts";
import type { WorkflowEngine } from "../ports/index.ts";
import { activeSpanContext, executionSpanContext, recordSpan } from "../telemetry/spans.ts";
import { recordWorkflowOutcome } from "./outcome.ts";

export type ReconcileExecutionsResult = {
  finished: { executionId: string; status: string }[];
  failed: { executionId: string; message: string }[];
};

export type ReconcileOptions = {
  now?: Date;
  // Executions untouched for this long are checked.
  staleAfterMs?: number;
  limit?: number;
};

export async function reconcileExecutions(
  deps: { db: Db; engine: WorkflowEngine },
  { now = new Date(), staleAfterMs = 5 * 60_000, limit = 100 }: ReconcileOptions = {},
): Promise<ReconcileExecutionsResult> {
  const { db, engine } = deps;
  const stale = await db
    .select()
    .from(executions)
    .where(
      and(
        inArray(executions.status, ["PENDING", "RUNNING"]),
        lt(executions.updatedAt, new Date(now.getTime() - staleAfterMs)),
      ),
    )
    .orderBy(asc(executions.updatedAt))
    .limit(limit);

  const result: ReconcileExecutionsResult = { finished: [], failed: [] };
  // A fix is a span in the trace of the execution, linked to the reconciler run.
  const traceFix = (row: (typeof stale)[number], fix: string, started: Date) =>
    recordSpan({
      name: "reconcile.fix",
      parent: executionSpanContext(row),
      start: started,
      end: new Date(),
      attributes: { "jobjockey.fix": fix },
      links: [activeSpanContext()].filter((c) => c !== undefined),
    });
  for (const row of stale) {
    const started = new Date();
    try {
      // Manual runs are started with their id as the name, so the ARN is known even if the API did
      // not get to record it.
      const executionArn = row.sfnExecutionArn ?? engine.executionArnFor(row.id);
      const workflow = await engine.describe(executionArn);
      if (!workflow) {
        if (row.status !== "PENDING") throw new Error(`workflow ${executionArn} does not exist`);
        // Pipeline nodes are started (again) by reconcilePipelineRuns.
        if (row.trigger === "pipeline") continue;
        await db
          .update(executions)
          .set({
            status: "FAILED",
            error: { error: "Execution.NotStarted", cause: "the workflow was never started" },
            finishedAt: now,
            updatedAt: now,
          })
          .where(and(eq(executions.id, row.id), eq(executions.status, "PENDING")));
        result.finished.push({ executionId: row.id, status: "FAILED" });
        traceFix(row, "not_started", started);
        continue;
      }
      const recorded = await recordWorkflowOutcome(db, workflow, now);
      if (recorded?.changed) {
        result.finished.push(recorded);
        traceFix(row, "missed_outcome", started);
      }
      if (!recorded) {
        // Still running: check it again after staleAfterMs, so long runs do not crowd out others.
        await db
          .update(executions)
          .set({ updatedAt: now, sfnExecutionArn: executionArn })
          .where(eq(executions.id, row.id));
      }
    } catch (e) {
      result.failed.push({
        executionId: row.id,
        message: e instanceof Error ? e.message : String(e),
      });
    }
  }
  return result;
}
