// Reads the applied config from the database and writes plans to it.
import { and, eq, inArray, isNull, type SQL, sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import {
  auditLogs,
  configRevisions,
  jobs,
  locks,
  notificationDestinations,
  pipelines,
  schedules,
} from "../db/schema.ts";
import type { DesiredJob, DesiredPipeline, DesiredSchedule, DesiredState } from "./model.ts";
import type { CurrentSchedule, CurrentState, Plan } from "./plan.ts";
import { schedulerNameFor } from "./scheduler-name.ts";

export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Queryable = Db | Tx;

// Serializes concurrent applies (e.g. two merges deploying at once). On Aurora DSQL the later one
// fails at commit and is retried from the start (db/client.ts), so it plans against what the
// first one wrote.
export async function lockForApply(tx: Tx) {
  const [lock] = await tx.select().from(locks).where(eq(locks.name, "config-apply")).for("update");
  if (!lock)
    throw new Error('the "config-apply" lock row is missing (it is made by the migrations)');
}

export async function loadCurrentState(db: Queryable): Promise<CurrentState> {
  const [jobRows, pipelineRows, destinationRows, scheduleRows] = await Promise.all([
    db.select().from(jobs).where(isNull(jobs.deletedAt)),
    db.select().from(pipelines).where(isNull(pipelines.deletedAt)),
    db.select().from(notificationDestinations),
    db.select().from(schedules).where(isNull(schedules.deletedAt)),
  ]);
  const schedulesOf = (targetType: "job" | "pipeline", targetId: string): CurrentSchedule[] =>
    scheduleRows
      .filter((s) => s.targetType === targetType && s.targetId === targetId)
      .map((s) => ({
        id: s.id,
        schedulerName: s.schedulerName,
        name: s.name,
        description: s.description,
        expression: s.expression,
        timezone: s.timezone,
        enabled: s.enabled,
        input: s.input as Record<string, unknown>,
        startAt: s.startAt?.toISOString() ?? null,
        endAt: s.endAt?.toISOString() ?? null,
        activation: s.activation as DesiredSchedule["activation"],
      }));
  return {
    jobs: jobRows.map((j) => ({
      id: j.id,
      name: j.name,
      description: j.description,
      ownerTeam: j.ownerTeam,
      runner: j.runner,
      target: j.target,
      defaultInput: j.defaultInput,
      timeoutSec: j.timeoutSec,
      retry: j.retry,
      concurrency: j.concurrency,
      notifications: j.notifications,
      logConfig: j.logConfig,
      manualRun: j.manualRun,
      schedules: schedulesOf("job", j.id),
    })) as CurrentState["jobs"],
    pipelines: pipelineRows.map((p) => ({
      id: p.id,
      name: p.name,
      description: p.description,
      ownerTeam: p.ownerTeam,
      nodes: p.nodes,
      timeoutSec: p.timeoutSec,
      concurrency: p.concurrency,
      notifications: p.notifications,
      manualRun: p.manualRun,
      schedules: schedulesOf("pipeline", p.id),
    })) as CurrentState["pipelines"],
    destinations: destinationRows.map((d) => ({
      id: d.id,
      name: d.name,
      type: "slack_webhook",
      secretName: d.secretName,
      channelLabel: d.channelLabel,
    })),
  };
}

export type RevisionInfo = { gitSha: string; actor: string };

// Applies a non-empty plan inside the caller's transaction and returns the new revision id.
export async function writePlan(
  tx: Tx,
  current: CurrentState,
  desired: DesiredState,
  plan: Plan,
  info: RevisionInfo,
): Promise<string> {
  const now = new Date();
  const [revision] = await tx
    .insert(configRevisions)
    .values({ gitSha: info.gitSha, appliedBy: info.actor, diff: plan })
    .returning({ id: configRevisions.id });
  const revisionId = (revision as { id: string }).id;

  const actions = (kind: string) => actionsOf(plan, kind);
  await writeDestinations(tx, desired, actions("destination"), now);
  const jobIds = await writeTargets(
    tx,
    "job",
    current.jobs,
    desired.jobs,
    actions("job"),
    revisionId,
    now,
  );
  const pipelineIds = await writeTargets(
    tx,
    "pipeline",
    current.pipelines,
    desired.pipelines,
    actions("pipeline"),
    revisionId,
    now,
  );
  await writeSchedules(tx, current, desired, { jobIds, pipelineIds }, actions("schedule"), now);

  const count = (action: string) => plan.changes.filter((c) => c.action === action).length;
  await tx.insert(auditLogs).values({
    actor: info.actor,
    actorType: "ci",
    action: "config.apply",
    resourceType: "config_revision",
    resourceId: revisionId,
    detail: {
      gitSha: info.gitSha,
      create: count("create"),
      update: count("update"),
      delete: count("delete"),
    },
  });
  return revisionId;
}

type ByAction = Record<"create" | "update" | "delete", Set<string>>;

// The names of the changes of `kind` in the plan, by action.
function actionsOf(plan: Plan, kind: string): ByAction {
  const byAction: ByAction = { create: new Set(), update: new Set(), delete: new Set() };
  for (const c of plan.changes) if (c.kind === kind) byAction[c.action].add(c.name);
  return byAction;
}

// Destinations are not referenced by foreign keys, so they are deleted outright.
async function writeDestinations(tx: Tx, desired: DesiredState, byAction: ByAction, now: Date) {
  for (const d of desired.destinations) {
    const values = {
      name: d.name,
      type: d.type,
      secretName: d.secretName,
      channelLabel: d.channelLabel,
    };
    if (byAction.create.has(d.name)) await tx.insert(notificationDestinations).values(values);
    if (byAction.update.has(d.name)) {
      await tx
        .update(notificationDestinations)
        .set({ ...values, updatedAt: now })
        .where(eq(notificationDestinations.name, d.name));
    }
  }
  if (byAction.delete.size > 0) {
    await tx
      .delete(notificationDestinations)
      .where(inArray(notificationDestinations.name, [...byAction.delete]));
  }
}

// The schedules of the jobs and pipelines, with the keys their changes have in a plan.
function schedulesByKey<S extends { name: string }>(state: {
  jobs: { name: string; schedules: S[] }[];
  pipelines: { name: string; schedules: S[] }[];
}) {
  return (["job", "pipeline"] as const).flatMap((type) =>
    state[type === "job" ? "jobs" : "pipelines"].flatMap((t) =>
      t.schedules.map((schedule) => ({
        key: `${type}/${t.name}/${schedule.name}`,
        type,
        targetName: t.name,
        schedule,
      })),
    ),
  );
}

async function writeSchedules(
  tx: Tx,
  current: CurrentState,
  desired: DesiredState,
  { jobIds, pipelineIds }: { jobIds: Map<string, string>; pipelineIds: Map<string, string> },
  byAction: ByAction,
  now: Date,
) {
  const currentSchedules = new Map(
    schedulesByKey(current).map(({ key, schedule }) => [key, schedule]),
  );
  const ids = { job: jobIds, pipeline: pipelineIds };
  for (const { key, type, targetName, schedule: s } of schedulesByKey(desired)) {
    if (byAction.create.has(key)) {
      await tx.insert(schedules).values({
        ...scheduleValues(s),
        targetType: type,
        targetId: ids[type].get(targetName) as string,
        name: s.name,
        schedulerName: schedulerNameFor(type, targetName, s.name),
      });
    }
    if (byAction.update.has(key)) {
      await tx
        .update(schedules)
        .set({ ...scheduleValues(s), ...activationKept(s), updatedAt: now })
        .where(eq(schedules.id, (currentSchedules.get(key) as CurrentSchedule).id));
    }
  }
  const deletedIds = [...byAction.delete].map(
    (key) => (currentSchedules.get(key) as CurrentSchedule).id,
  );
  if (deletedIds.length > 0) {
    await tx
      .update(schedules)
      .set({ ...NOT_ACTIVE, deletedAt: now, updatedAt: now })
      .where(and(inArray(schedules.id, deletedIds), isNull(schedules.deletedAt)));
  }
}

const NOT_ACTIVE = { activeUntil: null, activatedBy: null };

// An operator's activation survives applies that change other fields of the schedule. It ends when
// the schedule no longer allows activation, or is enabled (it runs anyway, and the activation would
// come back to life if it were disabled again).
const activationKept = (s: DesiredSchedule) => (s.activation && !s.enabled ? {} : NOT_ACTIVE);

// Writes jobs or pipelines and returns the ids of the desired ones by name.
async function writeTargets(
  tx: Tx,
  type: "job" | "pipeline",
  current: { id: string; name: string }[],
  desired: (DesiredJob | DesiredPipeline)[],
  byAction: ByAction,
  configRevisionId: string,
  now: Date,
): Promise<Map<string, string>> {
  const table = type === "job" ? jobs : pipelines;
  const ids = new Map(current.map((c) => [c.name, c.id]));
  for (const d of desired) {
    const { schedules: _schedules, ...values } = d;
    if (byAction.create.has(d.name)) {
      const [row] = await tx
        .insert(table)
        .values({ ...values, configRevisionId } as never)
        .returning({ id: table.id });
      ids.set(d.name, (row as { id: string }).id);
    }
    if (byAction.update.has(d.name)) {
      await tx
        .update(table)
        .set({ ...values, configRevisionId, updatedAt: now } as never)
        .where(eq(table.id, ids.get(d.name) as string));
    }
  }
  const deletedIds = current.filter((c) => byAction.delete.has(c.name)).map((c) => c.id);
  if (deletedIds.length > 0) {
    await tx
      .update(table)
      .set({ deletedAt: now, updatedAt: now })
      .where(inArray(table.id, deletedIds));
  }
  return ids;
}

const scheduleValues = (s: DesiredSchedule) => ({
  description: s.description,
  expression: s.expression,
  timezone: s.timezone,
  enabled: s.enabled,
  input: s.input,
  startAt: s.startAt ? new Date(s.startAt) : null,
  endAt: s.endAt ? new Date(s.endAt) : null,
  activation: s.activation,
});

export type ActiveSchedule = {
  id: string;
  schedulerName: string;
  targetType: "job" | "pipeline";
  targetId: string;
  description: string | null;
  expression: string;
  timezone: string;
  enabled: boolean;
  startAt: Date | null;
  endAt: Date | null;
  // Until when an operator turned it on (null when not activated, or never).
  activeUntil: Date | null;
};

// Schedules of jobs and pipelines that are not deleted: what EventBridge Scheduler should contain.
// `where` narrows them down (to one schedule, after it was activated).
export async function loadActiveSchedules(db: Queryable, where?: SQL): Promise<ActiveSchedule[]> {
  return db
    .select({
      id: schedules.id,
      schedulerName: schedules.schedulerName,
      targetType: schedules.targetType,
      targetId: schedules.targetId,
      description: schedules.description,
      expression: schedules.expression,
      timezone: schedules.timezone,
      enabled: schedules.enabled,
      startAt: schedules.startAt,
      endAt: schedules.endAt,
      activeUntil: schedules.activeUntil,
    })
    .from(schedules)
    .leftJoin(jobs, and(eq(schedules.targetType, "job"), eq(jobs.id, schedules.targetId)))
    .leftJoin(
      pipelines,
      and(eq(schedules.targetType, "pipeline"), eq(pipelines.id, schedules.targetId)),
    )
    .where(
      and(
        isNull(schedules.deletedAt),
        sql`coalesce(${jobs.id}, ${pipelines.id}) is not null`,
        isNull(jobs.deletedAt),
        isNull(pipelines.deletedAt),
        where,
      ),
    );
}
