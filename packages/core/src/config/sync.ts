// Makes EventBridge Scheduler match the schedules in the database. The database is the source of
// truth: config apply writes it first and then syncs, and the reconciler runs the same sync
// periodically to repair failed syncs and manual changes. It deletes every schedule in the group that
// the database does not have, so the group is dedicated to this system (infra/modules/scheduler).
import type { ScheduleRegistry, ScheduleSpec } from "../ports/index.ts";
import { canonicalJson } from "./plan.ts";
import type { ActiveSchedule } from "./repository.ts";

export type SchedulerTargets = {
  // Step Functions state machine that runs one job (docs/design.md §2.3).
  jobRunnerArn: string;
  // Lambda that starts a pipeline run (docs/design.md §2.5).
  pipelineStarterArn: string;
  // Role EventBridge Scheduler assumes to start them.
  roleArn: string;
  deadLetterArn: string | null;
};

const MAX_RETRY_ATTEMPTS = 3;
const MAX_EVENT_AGE_SECONDS = 3600;

export function toScheduleSpec(schedule: ActiveSchedule, targets: SchedulerTargets): ScheduleSpec {
  const isJob = schedule.targetType === "job";
  return {
    name: schedule.schedulerName,
    description: schedule.description,
    expression: schedule.expression,
    timezone: schedule.timezone,
    state: schedule.enabled ? "ENABLED" : "DISABLED",
    startAt: schedule.startAt?.toISOString() ?? null,
    endAt: schedule.endAt?.toISOString() ?? null,
    target: {
      arn: isJob ? targets.jobRunnerArn : targets.pipelineStarterArn,
      roleArn: targets.roleArn,
      // Definitions and the schedule's input are read from the database at run time, so only ids go
      // here and the Scheduler entry does not change when a job definition does.
      input: JSON.stringify({
        trigger: "scheduled",
        [isJob ? "jobId" : "pipelineId"]: schedule.targetId,
        scheduleId: schedule.id,
        scheduledAt: "<aws.scheduler.scheduled-time>",
      }),
      deadLetterArn: targets.deadLetterArn,
      maxRetryAttempts: MAX_RETRY_ATTEMPTS,
      maxEventAgeSeconds: MAX_EVENT_AGE_SECONDS,
    },
  };
}

export type SyncFailure = { name: string; action: "create" | "update" | "delete"; message: string };

export type SyncResult = {
  created: string[];
  updated: string[];
  deleted: string[];
  failed: SyncFailure[];
};

// Applies every difference it can and reports the ones that failed instead of stopping.
export async function syncSchedules(
  registry: ScheduleRegistry,
  desired: ScheduleSpec[],
): Promise<SyncResult> {
  const actual = new Map((await registry.list()).map((s) => [s.name, s]));
  const result: SyncResult = { created: [], updated: [], deleted: [], failed: [] };
  const attempt = async (name: string, action: SyncFailure["action"], run: () => Promise<void>) => {
    try {
      await run();
      result[action === "create" ? "created" : action === "update" ? "updated" : "deleted"].push(
        name,
      );
    } catch (e) {
      result.failed.push({ name, action, message: e instanceof Error ? e.message : String(e) });
    }
  };
  for (const spec of desired) {
    const existing = actual.get(spec.name);
    if (!existing) await attempt(spec.name, "create", () => registry.create(spec));
    else if (canonicalJson(existing) !== canonicalJson(spec)) {
      await attempt(spec.name, "update", () => registry.update(spec));
    }
  }
  const desiredNames = new Set(desired.map((s) => s.name));
  for (const name of actual.keys()) {
    if (!desiredNames.has(name)) await attempt(name, "delete", () => registry.delete(name));
  }
  return result;
}
