// Read models for the API: jobs, schedules (of jobs and pipelines) and executions.
import { and, asc, count, desc, eq, gte, inArray, isNull, lte, type SQL, sql } from "drizzle-orm";
import type { Concurrency, Notification } from "../config/model.ts";
import type { Db } from "../db/client.ts";
import { executions, jobs, pipelineRuns, pipelines, schedules } from "../db/schema.ts";
import type { Attempt, ExecutionErrorInfo, ExecutionStatus, JobSnapshot } from "./model.ts";

export type ScheduleView = {
  targetType: "job" | "pipeline";
  target: string;
  name: string;
  description: string | null;
  expression: string;
  timezone: string;
  enabled: boolean;
  input: Record<string, unknown>;
  startAt: string | null;
  endAt: string | null;
  // How long operators may turn it on for, when they may (schedules/activation.ts).
  activation: { maxMinutes: number } | null;
  // Set while an operator's activation runs it: until when, and who started it.
  activeUntil: string | null;
  activatedBy: string | null;
};

export type JobView = {
  name: string;
  description: string | null;
  ownerTeam: string;
  runner: "lambda" | "ecs";
  target: Record<string, unknown>;
  input: Record<string, unknown>;
  timeoutSeconds: number;
  retry: { maxAttempts: number; intervalSeconds: number; backoffRate: number };
  concurrency: Concurrency;
  notifications: Notification[];
  manualRun: { overridable: string[] };
  logGroup: string | null;
  schedules: ScheduleView[];
  updatedAt: string;
  // Executions running now, and not started yet (PENDING).
  runningCount: number;
  pendingCount: number;
};

export type ExecutionView = {
  id: string;
  job: string;
  trigger: "scheduled" | "manual" | "pipeline";
  triggeredBy: string;
  schedule: string | null;
  pipelineRunId: string | null;
  nodeId: string | null;
  status: ExecutionStatus;
  override: Record<string, unknown> | null;
  input: Record<string, unknown> | null;
  timeoutSeconds: number | null;
  error: ExecutionErrorInfo | null;
  output: unknown;
  attempts: Attempt[];
  scheduledAt: string | null;
  // Since when it waited for a slot (concurrency policy: queue); still waiting while PENDING.
  queuedAt: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
};

const iso = (d: Date | null) => d?.toISOString() ?? null;

type ScheduleRow = typeof schedules.$inferSelect;
// An activation that has ended is still in the row until the next one (nothing clears it on time),
// so `now` decides whether it is shown.
export const scheduleView = (
  s: ScheduleRow,
  target: string,
  now: Date = new Date(),
): ScheduleView => {
  const active = s.activeUntil !== null && s.activeUntil > now;
  return {
    targetType: s.targetType,
    target,
    name: s.name,
    description: s.description,
    expression: s.expression,
    timezone: s.timezone,
    enabled: s.enabled,
    input: s.input as Record<string, unknown>,
    startAt: iso(s.startAt),
    endAt: iso(s.endAt),
    activation: s.activation as ScheduleView["activation"],
    activeUntil: active ? iso(s.activeUntil) : null,
    activatedBy: active ? s.activatedBy : null,
  };
};

export type ActiveCounts = { runningCount: number; pendingCount: number };
const NO_ACTIVE: ActiveCounts = { runningCount: 0, pendingCount: 0 };

// How many executions or pipeline runs are RUNNING and PENDING, by their job or pipeline
// (`owner`), optionally of one only.
export async function activeCounts(
  db: Db,
  table: typeof executions | typeof pipelineRuns,
  ownerId?: string,
): Promise<Map<string, ActiveCounts>> {
  const owner = table === executions ? executions.jobId : pipelineRuns.pipelineId;
  const status = table === executions ? executions.status : pipelineRuns.status;
  const rows = await db
    .select({ owner, status, n: count() })
    .from(table as typeof executions)
    .where(and(inArray(status, ["PENDING", "RUNNING"]), ...(ownerId ? [eq(owner, ownerId)] : [])))
    .groupBy(owner, status);
  const counts = new Map<string, ActiveCounts>();
  for (const r of rows) {
    const c = counts.get(r.owner) ?? { ...NO_ACTIVE };
    if (r.status === "RUNNING") c.runningCount = r.n;
    else c.pendingCount = r.n;
    counts.set(r.owner, c);
  }
  return counts;
}
export const countsOf = (counts: Map<string, ActiveCounts>, id: string) =>
  counts.get(id) ?? NO_ACTIVE;

const jobView = (
  j: typeof jobs.$inferSelect,
  jobSchedules: ScheduleRow[],
  active: ActiveCounts,
): JobView => ({
  name: j.name,
  description: j.description,
  ownerTeam: j.ownerTeam,
  runner: j.runner,
  target: j.target as Record<string, unknown>,
  input: j.defaultInput as Record<string, unknown>,
  timeoutSeconds: j.timeoutSec,
  retry: j.retry as JobView["retry"],
  concurrency: j.concurrency as JobView["concurrency"],
  notifications: j.notifications as JobView["notifications"],
  manualRun: j.manualRun as JobView["manualRun"],
  logGroup: (j.logConfig as { logGroup: string } | null)?.logGroup ?? null,
  schedules: jobSchedules.map((s) => scheduleView(s, j.name)),
  updatedAt: j.updatedAt.toISOString(),
  ...active,
});

const activeJobSchedules = (db: Db) =>
  db
    .select()
    .from(schedules)
    .where(and(eq(schedules.targetType, "job"), isNull(schedules.deletedAt)))
    .orderBy(asc(schedules.name));

export async function listJobs(db: Db): Promise<JobView[]> {
  const [jobRows, scheduleRows, active] = await Promise.all([
    db.select().from(jobs).where(isNull(jobs.deletedAt)).orderBy(asc(jobs.name)),
    activeJobSchedules(db),
    activeCounts(db, executions),
  ]);
  return jobRows.map((j) =>
    jobView(
      j,
      scheduleRows.filter((s) => s.targetId === j.id),
      countsOf(active, j.id),
    ),
  );
}

export async function getJob(db: Db, name: string): Promise<JobView | null> {
  const [job] = await db
    .select()
    .from(jobs)
    .where(and(eq(jobs.name, name), isNull(jobs.deletedAt)));
  if (!job) return null;
  const [scheduleRows, active] = await Promise.all([
    db
      .select()
      .from(schedules)
      .where(
        and(
          eq(schedules.targetType, "job"),
          eq(schedules.targetId, job.id),
          isNull(schedules.deletedAt),
        ),
      )
      .orderBy(asc(schedules.name)),
    activeCounts(db, executions, job.id),
  ]);
  return jobView(job, scheduleRows, countsOf(active, job.id));
}

export async function listSchedules(
  db: Db,
  filter: { targetType?: "job" | "pipeline"; target?: string } = {},
): Promise<ScheduleView[]> {
  const targetName = sql<string>`coalesce(${jobs.name}, ${pipelines.name})`;
  const rows = await db
    .select({ schedule: schedules, target: targetName })
    .from(schedules)
    .leftJoin(
      jobs,
      and(eq(schedules.targetType, "job"), eq(jobs.id, schedules.targetId), isNull(jobs.deletedAt)),
    )
    .leftJoin(
      pipelines,
      and(
        eq(schedules.targetType, "pipeline"),
        eq(pipelines.id, schedules.targetId),
        isNull(pipelines.deletedAt),
      ),
    )
    .where(
      and(
        isNull(schedules.deletedAt),
        sql`${targetName} is not null`,
        ...(filter.targetType ? [eq(schedules.targetType, filter.targetType)] : []),
        ...(filter.target ? [eq(targetName, filter.target)] : []),
      ),
    )
    .orderBy(asc(schedules.targetType), asc(targetName), asc(schedules.name));
  return rows.map((r) => scheduleView(r.schedule, r.target));
}

const executionColumns = {
  execution: executions,
  jobName: jobs.name,
  scheduleName: schedules.name,
};

type ExecutionJoinRow = {
  execution: typeof executions.$inferSelect;
  jobName: string;
  scheduleName: string | null;
};

const executionView = ({
  execution: e,
  jobName,
  scheduleName,
}: ExecutionJoinRow): ExecutionView => {
  const snapshot = e.jobSnapshot as JobSnapshot | null;
  return {
    id: e.id,
    job: jobName,
    trigger: e.trigger,
    triggeredBy: e.triggeredBy,
    schedule: scheduleName,
    pipelineRunId: e.pipelineRunId,
    nodeId: e.nodeId,
    status: e.status,
    override: e.override as ExecutionView["override"],
    input: snapshot?.input ?? null,
    timeoutSeconds: snapshot?.timeoutSeconds ?? null,
    error: e.error as ExecutionView["error"],
    output: e.output ?? null,
    attempts: e.attempts as Attempt[],
    scheduledAt: iso(e.scheduledAt),
    queuedAt: iso(e.queuedAt),
    startedAt: iso(e.startedAt),
    finishedAt: iso(e.finishedAt),
    createdAt: e.createdAt.toISOString(),
  };
};

const selectExecutions = (db: Db) =>
  db
    .select(executionColumns)
    .from(executions)
    .innerJoin(jobs, eq(jobs.id, executions.jobId))
    .leftJoin(schedules, eq(schedules.id, executions.scheduleId));

export async function getExecution(db: Db, id: string): Promise<ExecutionView | null> {
  const [row] = await selectExecutions(db).where(eq(executions.id, id));
  return row ? executionView(row) : null;
}

export type ExecutionFilter = {
  job?: string;
  status?: ExecutionStatus;
  from?: Date;
  to?: Date;
  // The id of the last execution of the previous page.
  cursor?: string;
  limit?: number;
};

export async function listExecutions(
  db: Db,
  { job, status, from, to, cursor, limit = 50 }: ExecutionFilter = {},
): Promise<{ items: ExecutionView[]; nextCursor: string | null }> {
  const conditions: SQL[] = [];
  if (job) conditions.push(eq(jobs.name, job));
  if (status) conditions.push(eq(executions.status, status));
  if (from) conditions.push(gte(executions.createdAt, from));
  if (to) conditions.push(lte(executions.createdAt, to));
  if (cursor) {
    // Compared in SQL so that timestamps keep their microseconds.
    conditions.push(
      sql`(${executions.createdAt}, ${executions.id}) < (select c.created_at, c.id from executions c where c.id = ${cursor})`,
    );
  }
  const rows = await selectExecutions(db)
    .where(and(...conditions))
    .orderBy(desc(executions.createdAt), desc(executions.id))
    .limit(limit + 1);
  const items = rows.slice(0, limit).map(executionView);
  return {
    items,
    nextCursor: rows.length > limit ? (items[items.length - 1]?.id ?? null) : null,
  };
}
