// Compares the desired state with what is in the database. The plan is shown on PRs (`jobctl diff`),
// recorded in config_revisions, and drives the database writes in apply.
import type {
  DesiredDestination,
  DesiredJob,
  DesiredPipeline,
  DesiredSchedule,
  DesiredState,
} from "./model.ts";

export type ResourceKind = "destination" | "job" | "pipeline" | "schedule";
export type Action = "create" | "update" | "delete";

export type FieldChange = { field: string; before: unknown; after: unknown };

export type Change = {
  kind: ResourceKind;
  // Schedules are named "<job|pipeline>/<target name>/<schedule name>".
  name: string;
  action: Action;
  // Only for updates.
  fields: FieldChange[];
};

export type Plan = { changes: Change[] };

export type CurrentSchedule = DesiredSchedule & { id: string; schedulerName: string };
export type CurrentJob = Omit<DesiredJob, "schedules"> & {
  id: string;
  schedules: CurrentSchedule[];
};
export type CurrentPipeline = Omit<DesiredPipeline, "schedules"> & {
  id: string;
  schedules: CurrentSchedule[];
};
export type CurrentDestination = DesiredDestination & { id: string };
export type CurrentState = {
  jobs: CurrentJob[];
  pipelines: CurrentPipeline[];
  destinations: CurrentDestination[];
};

export const emptyState = (): CurrentState => ({ jobs: [], pipelines: [], destinations: [] });

export const scheduleKey = (targetType: "job" | "pipeline", target: string, schedule: string) =>
  `${targetType}/${target}/${schedule}`;

export function computePlan(current: CurrentState, desired: DesiredState): Plan {
  return {
    changes: [
      ...diffByName("destination", current.destinations, desired.destinations, ["id"]),
      ...diffByName("job", current.jobs, desired.jobs, ["id", "schedules"]),
      ...diffByName("pipeline", current.pipelines, desired.pipelines, ["id", "schedules"]),
      ...diffSchedules("job", current.jobs, desired.jobs),
      ...diffSchedules("pipeline", current.pipelines, desired.pipelines),
    ],
  };
}

function diffSchedules(
  targetType: "job" | "pipeline",
  current: { name: string; schedules: CurrentSchedule[] }[],
  desired: { name: string; schedules: DesiredSchedule[] }[],
): Change[] {
  const flatten = <S extends { name: string }>(targets: { name: string; schedules: S[] }[]) =>
    targets.flatMap((t) =>
      t.schedules.map((s) => ({ ...s, name: scheduleKey(targetType, t.name, s.name) })),
    );
  return diffByName("schedule", flatten(current), flatten(desired), ["id", "schedulerName"]);
}

function diffByName<C extends { name: string }, D extends { name: string }>(
  kind: ResourceKind,
  current: C[],
  desired: D[],
  ignore: string[],
): Change[] {
  const currentByName = new Map(current.map((c) => [c.name, c]));
  const desiredNames = new Set(desired.map((d) => d.name));
  const changes: Change[] = [];
  for (const d of desired) {
    const c = currentByName.get(d.name);
    if (!c) {
      changes.push({ kind, name: d.name, action: "create", fields: [] });
      continue;
    }
    const fields = diffFields(c, d, ["name", ...ignore]);
    if (fields.length > 0) changes.push({ kind, name: d.name, action: "update", fields });
  }
  for (const c of current) {
    if (!desiredNames.has(c.name))
      changes.push({ kind, name: c.name, action: "delete", fields: [] });
  }
  return changes.sort((a, b) => a.name.localeCompare(b.name));
}

function diffFields(current: object, desired: object, ignore: string[]): FieldChange[] {
  const keys = new Set([...Object.keys(current), ...Object.keys(desired)]);
  const fields: FieldChange[] = [];
  for (const key of [...keys].sort()) {
    if (ignore.includes(key)) continue;
    const before = (current as Record<string, unknown>)[key];
    const after = (desired as Record<string, unknown>)[key];
    if (canonicalJson(before) !== canonicalJson(after)) fields.push({ field: key, before, after });
  }
  return fields;
}

// JSON with sorted object keys, so that jsonb round trips (which reorder keys) compare equal.
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value ?? null, (_key, v) =>
    v !== null && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v,
  );
}

export const isEmptyPlan = (plan: Plan) => plan.changes.length === 0;
