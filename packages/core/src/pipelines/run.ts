// The lifecycle of a pipeline run (docs/design.md §2.5): created with all its nodes, advanced each
// time a node's execution finishes (the orchestrator, and the reconciler for missed events), and
// finished when every node is done, or when it is stopped or times out.
//
// Each step changes the database in one transaction under a lock on the run row, so that nodes
// finishing at the same time do not start a downstream node twice. Workflows are started after the
// commit; a node whose workflow did not start stays PENDING and is started by the next advance.
import { and, count, eq, inArray, isNull, type SQL } from "drizzle-orm";
import type { PipelineNode } from "../config/model.ts";
import type { Tx } from "../config/repository.ts";
import type { Db } from "../db/client.ts";
import { executions, jobs, pipelineRunNodes, pipelineRuns, pipelines } from "../db/schema.ts";
import { stopWorkflow } from "../executions/manual.ts";
import type { ExecutionErrorInfo, ExecutionStatus, RunOverride } from "../executions/model.ts";
import type { WorkflowEngine } from "../ports/index.ts";
import {
  isFailedNode,
  isTerminalNode,
  type NodeStatus,
  nodeStatusOf,
  type PipelineSnapshot,
} from "./model.ts";
import { decideNodes } from "./rules.ts";

export type PipelineDeps = { db: Db; engine: WorkflowEngine };

type PipelineRow = typeof pipelines.$inferSelect;
type RunRow = typeof pipelineRuns.$inferSelect;

export type NewRun = {
  trigger: "scheduled" | "manual";
  triggeredBy: string;
  scheduleId: string | null;
  scheduledAt: Date | null;
  // A schedule's input (scheduled runs).
  scheduleInput: Record<string, unknown>;
  override: RunOverride | null;
};

// Locked while counting running runs, so that runs of the same pipeline starting at once see each
// other (concurrency policy).
export async function lockPipeline(tx: Tx, where: SQL): Promise<PipelineRow> {
  const [pipeline] = await tx.select().from(pipelines).where(where).for("update");
  if (!pipeline) throw new Error("pipeline does not exist");
  if (pipeline.deletedAt) throw new Error(`pipeline "${pipeline.name}" has been deleted`);
  return pipeline;
}

// Records a run of `pipeline` (locked by the caller) with all of its nodes PENDING, or SKIPPED by
// the concurrency policy. A repeated delivery of the same schedule returns the first run.
export async function createRun(
  tx: Tx,
  pipeline: PipelineRow,
  run: NewRun,
  now: Date,
): Promise<{ id: string; created: boolean }> {
  const nodes = pipeline.nodes as PipelineNode[];
  const names = [...new Set(nodes.map((n) => n.job))];
  const jobRows = await tx
    .select({ id: jobs.id, name: jobs.name })
    .from(jobs)
    .where(and(inArray(jobs.name, names), isNull(jobs.deletedAt)));
  const jobIds = new Map(jobRows.map((j) => [j.name, j.id]));
  const missing = names.filter((n) => !jobIds.has(n));
  if (missing.length > 0) {
    throw new Error(
      `pipeline "${pipeline.name}" uses jobs that do not exist: ${missing.join(", ")}`,
    );
  }
  const snapshot: PipelineSnapshot = {
    pipelineName: pipeline.name,
    input: { ...run.scheduleInput, ...(run.override?.input ?? {}) },
    timeoutSeconds: run.override?.timeoutSeconds ?? pipeline.timeoutSec,
    nodes: nodes.map((n) => ({ ...n, jobId: jobIds.get(n.job) as string })),
  };

  const concurrency = pipeline.concurrency as { policy: "allow" | "skip"; max: number };
  const [running] = await tx
    .select({ n: count() })
    .from(pipelineRuns)
    .where(and(eq(pipelineRuns.pipelineId, pipeline.id), eq(pipelineRuns.status, "RUNNING")));
  const runningCount = running?.n ?? 0;
  const skip = concurrency.policy === "skip" && runningCount >= concurrency.max;

  const [inserted] = await tx
    .insert(pipelineRuns)
    .values({
      pipelineId: pipeline.id,
      scheduleId: run.scheduleId,
      trigger: run.trigger,
      triggeredBy: run.triggeredBy,
      override: run.override && Object.keys(run.override).length > 0 ? run.override : null,
      status: skip ? "SKIPPED" : "RUNNING",
      pipelineSnapshot: snapshot,
      error: skip
        ? {
            error: "ConcurrencyLimit",
            cause: `${runningCount} run(s) of "${pipeline.name}" running (max ${concurrency.max})`,
          }
        : null,
      scheduledAt: run.scheduledAt,
      startedAt: now,
      finishedAt: skip ? now : null,
    })
    .onConflictDoNothing()
    .returning({ id: pipelineRuns.id });
  if (!inserted) {
    const [existing] = await tx
      .select({ id: pipelineRuns.id })
      .from(pipelineRuns)
      .where(
        and(
          eq(pipelineRuns.scheduleId, run.scheduleId as string),
          eq(pipelineRuns.scheduledAt, run.scheduledAt as Date),
        ),
      );
    return { id: (existing as { id: string }).id, created: false };
  }
  await tx.insert(pipelineRunNodes).values(
    nodes.map((n) => ({
      pipelineRunId: inserted.id,
      nodeId: n.id,
      status: skip ? ("SKIPPED" as const) : ("PENDING" as const),
    })),
  );
  return { id: inserted.id, created: true };
}

export type AdvanceResult = {
  status: ExecutionStatus;
  // Node executions to start: new ones, and ones whose workflow did not start before (or started
  // without its ARN being recorded).
  toStart: string[];
};

// Brings the nodes up to date with their executions, decides the pending nodes whose upstream
// allows it (creating executions for those that run), and finishes the run when every node is done.
export async function advanceRun(db: Db, runId: string, now = new Date()): Promise<AdvanceResult> {
  return db.transaction(async (tx) => {
    const [run] = await tx
      .select()
      .from(pipelineRuns)
      .where(eq(pipelineRuns.id, runId))
      .for("update");
    if (!run) throw new Error(`pipeline run ${runId} does not exist`);
    const snapshot = run.pipelineSnapshot as PipelineSnapshot;

    const nodeRows = await tx
      .select()
      .from(pipelineRunNodes)
      .where(eq(pipelineRunNodes.pipelineRunId, runId));
    const executionRows = await tx
      .select({ id: executions.id, status: executions.status, arn: executions.sfnExecutionArn })
      .from(executions)
      .where(eq(executions.pipelineRunId, runId));
    const executionStatus = new Map(executionRows.map((e) => [e.id, e.status]));
    // Created, but their workflow was not (recorded as) started.
    const unstarted = new Set(
      executionRows.filter((e) => e.status === "PENDING" && !e.arn).map((e) => e.id),
    );

    const statuses = new Map<string, NodeStatus>();
    const updates = new Map<string, { status: NodeStatus; executionId?: string }>();
    for (const node of nodeRows) {
      const fromExecution = node.executionId && executionStatus.get(node.executionId);
      const status = fromExecution ? nodeStatusOf(fromExecution) : node.status;
      statuses.set(node.nodeId, status);
      if (status !== node.status) updates.set(node.nodeId, { status });
    }

    let status = run.status;
    if (run.status === "RUNNING") {
      for (const [nodeId, decision] of decideNodes(snapshot.nodes, statuses)) {
        if (decision !== "run") {
          statuses.set(nodeId, decision);
          updates.set(nodeId, { status: decision });
          continue;
        }
        const node = snapshot.nodes.find((n) => n.id === nodeId) as PipelineSnapshot["nodes"][0];
        const [execution] = await tx
          .insert(executions)
          .values({
            jobId: node.jobId,
            trigger: "pipeline",
            triggeredBy: run.triggeredBy,
            pipelineRunId: run.id,
            nodeId,
            status: "PENDING",
            scheduledAt: run.scheduledAt,
          })
          .returning({ id: executions.id });
        const executionId = (execution as { id: string }).id;
        executionStatus.set(executionId, "PENDING");
        unstarted.add(executionId);
        statuses.set(nodeId, "RUNNING");
        updates.set(nodeId, { status: "RUNNING", executionId });
      }
      if ([...statuses.values()].every(isTerminalNode)) {
        const failed = snapshot.nodes
          .filter((n) => {
            const s = statuses.get(n.id) as NodeStatus;
            return isFailedNode(s) && s !== "UPSTREAM_FAILED";
          })
          .map((n) => n.id);
        const anyFailed = [...statuses.values()].some(isFailedNode);
        status = anyFailed ? "FAILED" : "SUCCEEDED";
        await finish(tx, run, status, anyFailed ? nodesFailed(failed) : null, now);
      }
    }

    for (const [nodeId, update] of updates) {
      await tx
        .update(pipelineRunNodes)
        .set({ ...update, updatedAt: now })
        .where(and(eq(pipelineRunNodes.pipelineRunId, runId), eq(pipelineRunNodes.nodeId, nodeId)));
    }
    // So that the reconciler checks stale runs only.
    if (status === run.status) {
      await tx.update(pipelineRuns).set({ updatedAt: now }).where(eq(pipelineRuns.id, runId));
    }
    return { status, toStart: status === "RUNNING" ? [...unstarted] : [] };
  });
}

const nodesFailed = (nodeIds: string[]): ExecutionErrorInfo => ({
  error: "Pipeline.NodeFailed",
  // Only upstream failures, when a node was stopped by hand for example.
  cause: nodeIds.length > 0 ? `failed nodes: ${nodeIds.join(", ")}` : null,
});

async function finish(
  tx: Tx,
  run: RunRow,
  status: ExecutionStatus,
  error: ExecutionErrorInfo | null,
  now: Date,
) {
  await tx
    .update(pipelineRuns)
    .set({ status, error, finishedAt: now, updatedAt: now })
    .where(eq(pipelineRuns.id, run.id));
}

// Starts the workflows of node executions. Each is named after its execution (like manual runs), so
// starting one that already started is detected and does nothing. Tries all of them and throws if
// any failed, so that the caller (an event) is retried.
export async function startNodes(deps: PipelineDeps, executionIds: string[]): Promise<void> {
  const failures: string[] = [];
  for (const executionId of executionIds) {
    try {
      const executionArn = await ensureStarted(deps.engine, executionId);
      await deps.db
        .update(executions)
        .set({ sfnExecutionArn: executionArn, updatedAt: new Date() })
        .where(and(eq(executions.id, executionId), isNull(executions.sfnExecutionArn)));
    } catch (e) {
      failures.push(`${executionId}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (failures.length > 0) {
    throw new Error(`could not start ${failures.length} node(s): ${failures.join("; ")}`);
  }
}

async function ensureStarted(engine: WorkflowEngine, executionId: string): Promise<string> {
  const executionArn = engine.executionArnFor(executionId);
  if (await engine.describe(executionArn)) return executionArn;
  try {
    return await engine.start(executionId, { trigger: "pipeline", executionId });
  } catch (e) {
    // Started meanwhile by another advance of the same run.
    if (await engine.describe(executionArn)) return executionArn;
    throw e;
  }
}

export async function advanceAndStart(
  deps: PipelineDeps,
  runId: string,
  now = new Date(),
): Promise<AdvanceResult> {
  const result = await advanceRun(deps.db, runId, now);
  await startNodes(deps, result.toStart);
  return result;
}

// Advances the run that `executionId` is a node of, if any (after the execution finished).
export async function advanceAfterExecution(
  deps: PipelineDeps,
  executionId: string,
): Promise<(AdvanceResult & { pipelineRunId: string }) | null> {
  const [row] = await deps.db
    .select({ pipelineRunId: executions.pipelineRunId })
    .from(executions)
    .where(eq(executions.id, executionId));
  if (!row?.pipelineRunId) return null;
  return { pipelineRunId: row.pipelineRunId, ...(await advanceAndStart(deps, row.pipelineRunId)) };
}

// Ends a running run as ABORTED (stopped) or TIMED_OUT: pending nodes will not run, and the
// workflows of running nodes are stopped. Returns false if the run had already finished.
export async function endRun(
  deps: PipelineDeps,
  runId: string,
  status: "ABORTED" | "TIMED_OUT",
  error: ExecutionErrorInfo,
  now = new Date(),
): Promise<boolean> {
  const running = await deps.db.transaction(async (tx) => {
    const [run] = await tx
      .select()
      .from(pipelineRuns)
      .where(eq(pipelineRuns.id, runId))
      .for("update");
    if (run?.status !== "RUNNING") return null;
    await finish(tx, run, status, error, now);
    await tx
      .update(pipelineRunNodes)
      .set({ status: "ABORTED", updatedAt: now })
      .where(
        and(eq(pipelineRunNodes.pipelineRunId, runId), eq(pipelineRunNodes.status, "PENDING")),
      );
    return tx
      .select({ id: executions.id })
      .from(executions)
      .where(
        and(
          eq(executions.pipelineRunId, runId),
          inArray(executions.status, ["PENDING", "RUNNING"]),
        ),
      );
  });
  if (!running) return false;
  for (const { id } of running) {
    await stopWorkflow(deps, id, error.cause ?? error.error, now);
  }
  // Records the nodes' final statuses (the run itself stays as ended above).
  await advanceRun(deps.db, runId, now);
  return true;
}
