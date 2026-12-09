// Turning a disabled schedule on for a while, and off again early, from the console and the API
// (docs/design.md §4 "Operations from the console / API"). Only schedules whose config declares
// `activation` can be, for up to its maxMinutes. The definition does not change: the activation is
// state next to it (schedules.active_until), and the sync runs the schedule while it lasts
// (config/sync.ts).
import { and, eq, isNull } from "drizzle-orm";
import { scheduleKey } from "../config/plan.ts";
import { loadActiveSchedules } from "../config/repository.ts";
import { type SchedulerTargets, toScheduleSpec } from "../config/sync.ts";
import type { Db } from "../db/client.ts";
import { auditLogs, jobs, pipelines, schedules } from "../db/schema.ts";
import { ExecutionServiceError } from "../executions/errors.ts";
import { type Actor, actorLabel } from "../executions/manual.ts";
import { type ScheduleView, scheduleView } from "../executions/query.ts";
import type { ScheduleRegistry } from "../ports/index.ts";

export type ScheduleActivationDeps = {
  db: Db;
  registry: ScheduleRegistry;
  targets: SchedulerTargets;
};

export type ScheduleRef = {
  targetType: "job" | "pipeline";
  // The job's or pipeline's name.
  target: string;
  schedule: string;
};

export type ActivationRequest = ScheduleRef & { minutes: number; actor: Actor };

const MS_PER_MINUTE = 60_000;
const MS_PER_SECOND = 1000;

// Activating an active schedule again starts over from now (to extend it or to cut it shorter).
export async function activateSchedule(
  deps: ScheduleActivationDeps,
  { minutes, actor, ...ref }: ActivationRequest,
  now: Date = new Date(),
): Promise<ScheduleView> {
  const row = await findSchedule(deps.db, ref);
  const what = `schedule "${scheduleKey(ref.targetType, ref.target, ref.schedule)}"`;
  const activation = row.activation as { maxMinutes: number } | null;
  if (!activation) {
    throw new ExecutionServiceError(
      "invalid",
      `${what} cannot be activated: its config has no activation`,
    );
  }
  if (row.enabled) {
    throw new ExecutionServiceError("invalid", `${what} is enabled, so it runs already`);
  }
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > activation.maxMinutes) {
    throw new ExecutionServiceError(
      "invalid",
      `${what} can be activated for 1 to ${activation.maxMinutes} minutes, not ${minutes}`,
    );
  }
  // Whole seconds, which is what Scheduler keeps of its end date, so that syncs compare equal.
  const from = Math.floor(now.getTime() / MS_PER_SECOND) * MS_PER_SECOND;
  const activeUntil = new Date(from + minutes * MS_PER_MINUTE);
  const label = actorLabel(actor);
  await deps.db
    .update(schedules)
    .set({ activeUntil, activatedBy: label, updatedAt: now })
    .where(eq(schedules.id, row.id));
  await audit(deps.db, actor, "schedule.activate", ref, {
    minutes,
    activeUntil: activeUntil.toISOString(),
    ...(isActive(row, now) ? { replaced: row.activeUntil?.toISOString() } : {}),
  });
  await syncSchedule(deps, row.id, now);
  return viewOf(deps.db, ref, now);
}

// Ends an activation before its time. The schedule goes back to what config/ says (disabled).
export async function deactivateSchedule(
  deps: ScheduleActivationDeps,
  { actor, ...ref }: ScheduleRef & { actor: Actor },
  now: Date = new Date(),
): Promise<ScheduleView> {
  const row = await findSchedule(deps.db, ref);
  if (!isActive(row, now)) {
    throw new ExecutionServiceError(
      "conflict",
      `schedule "${scheduleKey(ref.targetType, ref.target, ref.schedule)}" is not activated`,
    );
  }
  await deps.db
    .update(schedules)
    .set({ activeUntil: null, activatedBy: null, updatedAt: now })
    .where(eq(schedules.id, row.id));
  await audit(deps.db, actor, "schedule.deactivate", ref, {
    activeUntil: row.activeUntil?.toISOString(),
  });
  await syncSchedule(deps, row.id, now);
  return viewOf(deps.db, ref, now);
}

const isActive = (row: { activeUntil: Date | null }, now: Date) =>
  row.activeUntil !== null && row.activeUntil > now;

async function findSchedule(db: Db, { targetType, target, schedule }: ScheduleRef) {
  const owner = targetType === "job" ? jobs : pipelines;
  const [row] = await db
    .select({ schedule: schedules })
    .from(schedules)
    .innerJoin(owner, eq(owner.id, schedules.targetId))
    .where(
      and(
        eq(schedules.targetType, targetType),
        eq(owner.name, target),
        isNull(owner.deletedAt),
        eq(schedules.name, schedule),
        isNull(schedules.deletedAt),
      ),
    );
  if (!row) {
    throw new ExecutionServiceError(
      "not_found",
      `${targetType} "${target}" has no schedule "${schedule}"`,
    );
  }
  return row.schedule;
}

async function viewOf(db: Db, ref: ScheduleRef, now: Date): Promise<ScheduleView> {
  return scheduleView(await findSchedule(db, ref), ref.target, now);
}

// Audited by the schedule's key ("job/<name>/<schedule>"), which says what it is without a lookup.
async function audit(
  db: Db,
  actor: Actor,
  action: string,
  ref: ScheduleRef,
  detail: Record<string, unknown>,
) {
  await db.insert(auditLogs).values({
    actor: actorLabel(actor),
    actorType: actor.type,
    action,
    resourceType: "schedule",
    resourceId: scheduleKey(ref.targetType, ref.target, ref.schedule),
    detail: { [ref.targetType]: ref.target, schedule: ref.schedule, ...detail },
  });
}

// Updates the one schedule in Scheduler now instead of waiting for the reconciler. The database is
// the source of truth, so a failure here does not undo the activation: it is logged, and the
// reconciler (every 10 minutes) makes Scheduler match, as it does after a failed config apply sync.
async function syncSchedule(deps: ScheduleActivationDeps, scheduleId: string, now: Date) {
  const [schedule] = await loadActiveSchedules(deps.db, eq(schedules.id, scheduleId));
  if (!schedule) return;
  try {
    await deps.registry.update(toScheduleSpec(schedule, deps.targets, now));
  } catch (e) {
    console.error(
      JSON.stringify({
        message: "could not update the schedule in Scheduler; the reconciler will",
        schedulerName: schedule.schedulerName,
        error: e instanceof Error ? e.message : String(e),
      }),
    );
  }
}
