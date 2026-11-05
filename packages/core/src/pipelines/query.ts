// Read models for the API: pipelines and pipeline runs.
import { and, asc, desc, eq, isNull, type SQL, sql } from "drizzle-orm";
import type { Concurrency, Notification, PipelineNode } from "../config/model.ts";
import type { Db } from "../db/client.ts";
import { executions, pipelineRunNodes, pipelineRuns, pipelines, schedules } from "../db/schema.ts";
import type { ExecutionErrorInfo, ExecutionStatus, RunOverride } from "../executions/model.ts";
import {
  type ActiveCounts,
  activeCounts,
  countsOf,
  type ScheduleView,
  scheduleView,
} from "../executions/query.ts";
import type { NodeStatus, PipelineSnapshot } from "./model.ts";

export type PipelineView = {
  name: string;
  description: string | null;
  ownerTeam: string;
  nodes: PipelineNode[];
  timeoutSeconds: number;
  concurrency: Concurrency;
  notifications: Notification[];
  manualRun: { overridable: string[] };
  schedules: ScheduleView[];
  updatedAt: string;
  // Runs running now, and not started yet (PENDING).
  runningCount: number;
  pendingCount: number;
};

export type PipelineRunSummary = {
  id: string;
  pipeline: string;
  trigger: "scheduled" | "manual" | "pipeline";
  triggeredBy: string;
  schedule: string | null;
  status: ExecutionStatus;
  // The run this one retries.
  retryOf: string | null;
  override: RunOverride | null;
  input: Record<string, unknown>;
  timeoutSeconds: number;
  error: ExecutionErrorInfo | null;
  scheduledAt: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
};

export type PipelineRunNodeView = PipelineNode & {
  status: NodeStatus;
  executionId: string | null;
  startedAt: string | null;
  finishedAt: string | null;
};

export type PipelineRunView = PipelineRunSummary & { nodes: PipelineRunNodeView[] };

const iso = (d: Date | null) => d?.toISOString() ?? null;

type ScheduleRow = typeof schedules.$inferSelect;

const pipelineView = (
  p: typeof pipelines.$inferSelect,
  rows: ScheduleRow[],
  active: ActiveCounts,
): PipelineView => ({
  name: p.name,
  description: p.description,
  ownerTeam: p.ownerTeam,
  nodes: p.nodes as PipelineNode[],
  timeoutSeconds: p.timeoutSec,
  concurrency: p.concurrency as PipelineView["concurrency"],
  notifications: p.notifications as PipelineView["notifications"],
  manualRun: p.manualRun as PipelineView["manualRun"],
  schedules: rows.map((s) => scheduleView(s, p.name)),
  updatedAt: p.updatedAt.toISOString(),
  ...active,
});

const pipelineSchedules = (db: Db, pipelineId?: string) =>
  db
    .select()
    .from(schedules)
    .where(
      and(
        eq(schedules.targetType, "pipeline"),
        isNull(schedules.deletedAt),
        ...(pipelineId ? [eq(schedules.targetId, pipelineId)] : []),
      ),
    )
    .orderBy(asc(schedules.name));

export async function listPipelines(db: Db): Promise<PipelineView[]> {
  const [rows, scheduleRows, active] = await Promise.all([
    db.select().from(pipelines).where(isNull(pipelines.deletedAt)).orderBy(asc(pipelines.name)),
    pipelineSchedules(db),
    activeCounts(db, pipelineRuns),
  ]);
  return rows.map((p) =>
    pipelineView(
      p,
      scheduleRows.filter((s) => s.targetId === p.id),
      countsOf(active, p.id),
    ),
  );
}

export async function getPipeline(db: Db, name: string): Promise<PipelineView | null> {
  const [pipeline] = await db
    .select()
    .from(pipelines)
    .where(and(eq(pipelines.name, name), isNull(pipelines.deletedAt)));
  if (!pipeline) return null;
  const [scheduleRows, active] = await Promise.all([
    pipelineSchedules(db, pipeline.id),
    activeCounts(db, pipelineRuns, pipeline.id),
  ]);
  return pipelineView(pipeline, scheduleRows, countsOf(active, pipeline.id));
}

type RunJoinRow = {
  run: typeof pipelineRuns.$inferSelect;
  pipelineName: string;
  scheduleName: string | null;
};

const runSummary = ({ run, pipelineName, scheduleName }: RunJoinRow): PipelineRunSummary => {
  const snapshot = run.pipelineSnapshot as PipelineSnapshot;
  return {
    id: run.id,
    pipeline: pipelineName,
    trigger: run.trigger,
    triggeredBy: run.triggeredBy,
    schedule: scheduleName,
    status: run.status,
    retryOf: run.retryOf,
    override: run.override as RunOverride | null,
    input: snapshot.input,
    timeoutSeconds: snapshot.timeoutSeconds,
    error: run.error as ExecutionErrorInfo | null,
    scheduledAt: iso(run.scheduledAt),
    startedAt: iso(run.startedAt),
    finishedAt: iso(run.finishedAt),
    createdAt: run.createdAt.toISOString(),
  };
};

const selectRuns = (db: Db) =>
  db
    .select({ run: pipelineRuns, pipelineName: pipelines.name, scheduleName: schedules.name })
    .from(pipelineRuns)
    .innerJoin(pipelines, eq(pipelines.id, pipelineRuns.pipelineId))
    .leftJoin(schedules, eq(schedules.id, pipelineRuns.scheduleId));

export async function getPipelineRun(db: Db, id: string): Promise<PipelineRunView | null> {
  const [row] = await selectRuns(db).where(eq(pipelineRuns.id, id));
  if (!row) return null;
  const nodeRows = await db
    .select({
      nodeId: pipelineRunNodes.nodeId,
      status: pipelineRunNodes.status,
      executionId: pipelineRunNodes.executionId,
      startedAt: executions.startedAt,
      finishedAt: executions.finishedAt,
    })
    .from(pipelineRunNodes)
    .leftJoin(executions, eq(executions.id, pipelineRunNodes.executionId))
    .where(eq(pipelineRunNodes.pipelineRunId, id));
  const byId = new Map(nodeRows.map((n) => [n.nodeId, n]));
  const snapshot = row.run.pipelineSnapshot as PipelineSnapshot;
  return {
    ...runSummary(row),
    // In the order of the definition.
    nodes: snapshot.nodes.map(({ jobId: _, ...node }) => {
      const n = byId.get(node.id);
      return {
        ...node,
        status: n?.status ?? "PENDING",
        executionId: n?.executionId ?? null,
        startedAt: iso(n?.startedAt ?? null),
        finishedAt: iso(n?.finishedAt ?? null),
      };
    }),
  };
}

export type PipelineRunFilter = {
  pipeline?: string;
  status?: ExecutionStatus;
  // The id of the last run of the previous page.
  cursor?: string;
  limit?: number;
};

export async function listPipelineRuns(
  db: Db,
  { pipeline, status, cursor, limit = 50 }: PipelineRunFilter = {},
): Promise<{ items: PipelineRunSummary[]; nextCursor: string | null }> {
  const conditions: SQL[] = [];
  if (pipeline) conditions.push(eq(pipelines.name, pipeline));
  if (status) conditions.push(eq(pipelineRuns.status, status));
  if (cursor) {
    conditions.push(
      sql`(${pipelineRuns.createdAt}, ${pipelineRuns.id}) < (select c.created_at, c.id from pipeline_runs c where c.id = ${cursor})`,
    );
  }
  const rows = await selectRuns(db)
    .where(and(...conditions))
    .orderBy(desc(pipelineRuns.createdAt), desc(pipelineRuns.id))
    .limit(limit + 1);
  const items = rows.slice(0, limit).map(runSummary);
  return {
    items,
    nextCursor: rows.length > limit ? (items[items.length - 1]?.id ?? null) : null,
  };
}
