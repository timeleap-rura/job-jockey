// Starting and stopping pipeline runs: from EventBridge Scheduler (the pipeline-starter Lambda),
// and manual runs and stops from the API (docs/design.md §2.5, §4).
import { and, eq, isNull } from "drizzle-orm";
import { canonicalJson } from "../config/plan.ts";
import { auditLogs, pipelineRunNodes, pipelineRuns, pipelines, schedules } from "../db/schema.ts";
import { ExecutionServiceError } from "../executions/errors.ts";
import { type Actor, actorLabel, checkOverride, withIdempotency } from "../executions/manual.ts";
import type { RunOverride } from "../executions/model.ts";
import { type PipelineSnapshot, starterInputSchema } from "./model.ts";
import { getPipelineRun, type PipelineRunView } from "./query.ts";
import { advanceAndStart, createRun, endRun, lockPipeline, type PipelineDeps } from "./run.ts";

export type StartedRun = { pipelineRunId: string; created: boolean; status: string };

// A scheduled run. Repeated deliveries of the same scheduled time return the first run (and start
// its nodes if they did not start).
export async function startScheduledRun(
  deps: PipelineDeps,
  input: unknown,
  now = new Date(),
): Promise<StartedRun> {
  const parsed = starterInputSchema.safeParse(input);
  if (!parsed.success) throw new Error(`invalid pipeline-starter input: ${parsed.error.message}`);
  const { pipelineId, scheduleId, scheduledAt } = parsed.data;
  const { id, created } = await deps.db.transaction(async (tx) => {
    const pipeline = await lockPipeline(tx, eq(pipelines.id, pipelineId));
    const [schedule] = await tx.select().from(schedules).where(eq(schedules.id, scheduleId));
    if (!schedule) throw new Error(`schedule ${scheduleId} does not exist`);
    return createRun(
      tx,
      pipeline,
      {
        trigger: "scheduled",
        triggeredBy: "scheduler",
        scheduleId,
        // EventBridge Scheduler fills in <aws.scheduler.scheduled-time>; MiniStack leaves it as is
        // (docs/design.md §2.9), and then the time it was received stands in.
        scheduledAt: parseDate(scheduledAt) ?? now,
        scheduleInput: schedule.input as Record<string, unknown>,
        override: null,
      },
      now,
    );
  });
  const { status } = await advanceAndStart(deps, id, now);
  return { pipelineRunId: id, created, status };
}

export type ManualPipelineRunRequest = {
  pipelineName: string;
  override: RunOverride;
  actor: Actor;
  idempotencyKey?: string;
};

export async function startManualPipelineRun(
  deps: PipelineDeps,
  request: ManualPipelineRunRequest,
): Promise<PipelineRunView> {
  const { idempotencyKey } = request;
  if (!idempotencyKey) return startManual(deps, request);
  return withIdempotency(
    deps.db,
    request.actor,
    idempotencyKey,
    canonicalJson({ pipeline: request.pipelineName, override: request.override }),
    () => startManual(deps, request),
    (id) => getPipelineRun(deps.db, id),
  );
}

async function startManual(
  deps: PipelineDeps,
  { pipelineName, override, actor }: ManualPipelineRunRequest,
): Promise<PipelineRunView> {
  const { db } = deps;
  const triggeredBy = actorLabel(actor);
  const { id } = await db.transaction(async (tx) => {
    const [found] = await tx
      .select({ id: pipelines.id })
      .from(pipelines)
      .where(and(eq(pipelines.name, pipelineName), isNull(pipelines.deletedAt)));
    if (!found) {
      throw new ExecutionServiceError("not_found", `pipeline "${pipelineName}" does not exist`);
    }
    const pipeline = await lockPipeline(tx, eq(pipelines.id, found.id));
    checkOverride(`pipeline "${pipelineName}"`, pipeline.manualRun, override);
    return createRun(
      tx,
      pipeline,
      {
        trigger: "manual",
        triggeredBy,
        scheduleId: null,
        scheduledAt: null,
        scheduleInput: {},
        override,
      },
      new Date(),
    );
  });
  await db.insert(auditLogs).values({
    actor: triggeredBy,
    actorType: actor.type,
    action: "pipeline_run.start",
    resourceType: "pipeline_run",
    resourceId: id,
    detail: { pipeline: pipelineName, override },
  });
  try {
    await advanceAndStart(deps, id);
  } catch (e) {
    // The run is recorded; nodes that did not start are started by the reconciler.
    console.error(
      JSON.stringify({ message: "could not start nodes", pipelineRunId: id, error: String(e) }),
    );
  }
  return (await getPipelineRun(db, id)) as PipelineRunView;
}

// Statuses a run can be retried from: it failed, timed out or was stopped.
export const RETRYABLE_STATUSES = ["FAILED", "TIMED_OUT", "ABORTED"];

// Runs the nodes of a finished run again, except those that succeeded (docs/design.md §2.5): a new
// run with the same definition and input, whose succeeded nodes keep the earlier executions.
export async function retryPipelineRun(
  deps: PipelineDeps,
  request: { runId: string; actor: Actor; idempotencyKey?: string },
): Promise<PipelineRunView> {
  const { idempotencyKey } = request;
  if (!idempotencyKey) return retry(deps, request);
  return withIdempotency(
    deps.db,
    request.actor,
    idempotencyKey,
    canonicalJson({ retry: request.runId }),
    () => retry(deps, request),
    (id) => getPipelineRun(deps.db, id),
  );
}

async function retry(
  deps: PipelineDeps,
  { runId, actor }: { runId: string; actor: Actor },
): Promise<PipelineRunView> {
  const { db } = deps;
  const triggeredBy = actorLabel(actor);
  const { id } = await db.transaction(async (tx) => {
    const [original] = await tx.select().from(pipelineRuns).where(eq(pipelineRuns.id, runId));
    if (!original) {
      throw new ExecutionServiceError("not_found", `pipeline run ${runId} does not exist`);
    }
    if (!RETRYABLE_STATUSES.includes(original.status)) {
      throw new ExecutionServiceError(
        "conflict",
        `only failed, timed out or stopped runs can be retried (this one is ${original.status})`,
      );
    }
    const pipeline = await lockPipeline(tx, eq(pipelines.id, original.pipelineId)).catch((e) => {
      throw new ExecutionServiceError("conflict", (e as Error).message);
    });
    const nodes = await tx
      .select()
      .from(pipelineRunNodes)
      .where(eq(pipelineRunNodes.pipelineRunId, runId));
    const succeeded = new Map(
      nodes
        .filter((n) => n.status === "SUCCEEDED" && n.executionId)
        .map((n) => [n.nodeId, n.executionId as string]),
    );
    return createRun(
      tx,
      pipeline,
      {
        trigger: "manual",
        triggeredBy,
        scheduleId: null,
        scheduledAt: original.scheduledAt,
        scheduleInput: {},
        override: original.override as RunOverride | null,
        retry: { of: runId, snapshot: original.pipelineSnapshot as PipelineSnapshot, succeeded },
      },
      new Date(),
    );
  });
  await db.insert(auditLogs).values({
    actor: triggeredBy,
    actorType: actor.type,
    action: "pipeline_run.retry",
    resourceType: "pipeline_run",
    resourceId: id,
    detail: { retryOf: runId },
  });
  try {
    await advanceAndStart(deps, id);
  } catch (e) {
    // As for manual runs: the reconciler starts nodes that did not start.
    console.error(
      JSON.stringify({ message: "could not start nodes", pipelineRunId: id, error: String(e) }),
    );
  }
  return (await getPipelineRun(db, id)) as PipelineRunView;
}

export async function stopPipelineRun(
  deps: PipelineDeps,
  runId: string,
  actor: Actor,
): Promise<PipelineRunView> {
  const { db } = deps;
  const current = await getPipelineRun(db, runId);
  if (!current)
    throw new ExecutionServiceError("not_found", `pipeline run ${runId} does not exist`);
  const cause = `stopped by ${actorLabel(actor)}`;
  const stopped = await endRun(deps, runId, "ABORTED", { error: "Pipeline.Stopped", cause });
  if (!stopped) {
    const latest = (await getPipelineRun(db, runId)) as PipelineRunView;
    throw new ExecutionServiceError("conflict", `pipeline run is already ${latest.status}`);
  }
  await db.insert(auditLogs).values({
    actor: actorLabel(actor),
    actorType: actor.type,
    action: "pipeline_run.stop",
    resourceType: "pipeline_run",
    resourceId: runId,
    detail: { pipeline: current.pipeline },
  });
  return (await getPipelineRun(db, runId)) as PipelineRunView;
}

const parseDate = (value: string | undefined) => {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};
