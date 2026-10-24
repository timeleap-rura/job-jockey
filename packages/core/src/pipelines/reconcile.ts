// Run by the reconciler after reconcileExecutions: ends pipeline runs that ran past their timeout,
// advances runs that nothing advanced for a while (a lost status change event, node executions
// finished by reconcileExecutions, or nodes whose workflow failed to start), and starts or skips
// queued runs.
import { and, asc, eq, lt, sql } from "drizzle-orm";
import { pipelineRuns } from "../db/schema.ts";
import type { PipelineSnapshot } from "./model.ts";
import { advanceAndStart, endRun, type PipelineDeps, promoteAndStart } from "./run.ts";

export type ReconcilePipelineRunsResult = {
  finished: { pipelineRunId: string; status: string }[];
  failed: { pipelineRunId: string; message: string }[];
};

export async function reconcilePipelineRuns(
  deps: PipelineDeps,
  {
    now = new Date(),
    staleAfterMs = 5 * 60_000,
    limit = 100,
  }: { now?: Date; staleAfterMs?: number; limit?: number } = {},
): Promise<ReconcilePipelineRunsResult> {
  const result: ReconcilePipelineRunsResult = { finished: [], failed: [] };
  const attempt = async (pipelineRunId: string, f: () => Promise<string | null>) => {
    try {
      const status = await f();
      if (status) result.finished.push({ pipelineRunId, status });
    } catch (e) {
      result.failed.push({ pipelineRunId, message: e instanceof Error ? e.message : String(e) });
    }
  };

  const timedOut = await deps.db
    .select({ id: pipelineRuns.id, snapshot: pipelineRuns.pipelineSnapshot })
    .from(pipelineRuns)
    .where(
      and(
        eq(pipelineRuns.status, "RUNNING"),
        sql`${pipelineRuns.startedAt} + ((${pipelineRuns.pipelineSnapshot}->>'timeoutSeconds')::int * interval '1 second') < ${now.toISOString()}::timestamptz`,
      ),
    )
    .orderBy(asc(pipelineRuns.startedAt))
    .limit(limit);
  for (const run of timedOut) {
    const { timeoutSeconds } = run.snapshot as PipelineSnapshot;
    await attempt(run.id, async () => {
      const cause = `the run did not finish within timeoutSeconds (${timeoutSeconds})`;
      const ended = await endRun(
        deps,
        run.id,
        "TIMED_OUT",
        { error: "Pipeline.Timeout", cause },
        now,
      );
      return ended ? "TIMED_OUT" : null;
    });
  }

  const stale = await deps.db
    .select({ id: pipelineRuns.id })
    .from(pipelineRuns)
    .where(
      and(
        eq(pipelineRuns.status, "RUNNING"),
        lt(pipelineRuns.updatedAt, new Date(now.getTime() - staleAfterMs)),
      ),
    )
    .orderBy(asc(pipelineRuns.updatedAt))
    .limit(limit);
  for (const run of stale) {
    await attempt(run.id, async () => {
      const { status } = await advanceAndStart(deps, run.id, now);
      return status === "RUNNING" ? null : status;
    });
  }
  // Queued runs: start them if a slot is free (the run that freed it may not have got to it), and
  // skip those that waited too long.
  const queuedPipelines = await deps.db
    .selectDistinct({ pipelineId: pipelineRuns.pipelineId })
    .from(pipelineRuns)
    .where(eq(pipelineRuns.status, "PENDING"))
    .limit(limit);
  for (const { pipelineId } of queuedPipelines) {
    try {
      const promoted = await promoteAndStart(deps, pipelineId, now);
      for (const id of promoted.skipped)
        result.finished.push({ pipelineRunId: id, status: "SKIPPED" });
    } catch (e) {
      result.failed.push({
        pipelineRunId: `pipeline ${pipelineId}`,
        message: e instanceof Error ? e.message : String(e),
      });
    }
  }
  return result;
}
