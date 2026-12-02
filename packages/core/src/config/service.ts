// What config-apply (and `jojo --local`) runs: load and check the config, compute the plan, write
// it to the database in one transaction, then sync EventBridge Scheduler.
import type { Db } from "../db/client.ts";
import type { ResourceInspector, ScheduleRegistry, SecretStore } from "../ports/index.ts";
import { checkResources } from "./check.ts";
import { type ConfigFiles, loadConfig } from "./load.ts";
import type { ConfigError } from "./model.ts";
import { computePlan, isEmptyPlan, type Plan } from "./plan.ts";
import {
  loadActiveSchedules,
  loadCurrentState,
  lockForApply,
  type RevisionInfo,
  writePlan,
} from "./repository.ts";
import { type SchedulerTargets, type SyncResult, syncSchedules, toScheduleSpec } from "./sync.ts";
import { checkSystemJobs, type SystemJobTargets } from "./system.ts";

export type ConfigServiceDeps = {
  db: Db;
  registry: ScheduleRegistry;
  inspector: ResourceInspector;
  secrets: SecretStore;
  // The environment this deployment serves; config for other environments is rejected.
  env: string;
  accountId: string;
  region: string;
  targets: SchedulerTargets;
  // Jobs of job-jockey itself, which config/ must define (system.ts).
  systemJobs: SystemJobTargets;
};

export type ConfigResult = {
  env: string;
  mode: "plan" | "apply";
  ok: boolean;
  errors: ConfigError[];
  plan: Plan | null;
  // Set when apply wrote a new revision (not when the plan was empty).
  revisionId: string | null;
  sync: SyncResult | null;
};

export async function planConfig(
  deps: ConfigServiceDeps,
  files: ConfigFiles,
): Promise<ConfigResult> {
  const prepared = await prepare(deps, files);
  if (!prepared.ok) return failed(deps.env, "plan", prepared.errors);
  const current = await loadCurrentState(deps.db);
  return {
    env: deps.env,
    mode: "plan",
    ok: true,
    errors: [],
    plan: computePlan(current, prepared.state),
    revisionId: null,
    sync: null,
  };
}

export async function applyConfig(
  deps: ConfigServiceDeps,
  files: ConfigFiles,
  info: RevisionInfo,
): Promise<ConfigResult> {
  const prepared = await prepare(deps, files);
  if (!prepared.ok) return failed(deps.env, "apply", prepared.errors);
  const { plan, revisionId } = await deps.db.transaction(async (tx) => {
    await lockForApply(tx);
    const current = await loadCurrentState(tx);
    const plan = computePlan(current, prepared.state);
    if (isEmptyPlan(plan)) return { plan, revisionId: null };
    return { plan, revisionId: await writePlan(tx, current, prepared.state, plan, info) };
  });
  // Synced even when nothing changed, so that re-running apply repairs a previously failed sync.
  const sync = await syncFromDatabase(deps);
  return {
    env: deps.env,
    mode: "apply",
    ok: sync.failed.length === 0,
    errors: [],
    plan,
    revisionId,
    sync,
  };
}

export async function syncFromDatabase(
  deps: Pick<ConfigServiceDeps, "db" | "registry" | "targets">,
  now: Date = new Date(),
): Promise<SyncResult> {
  const schedules = await loadActiveSchedules(deps.db);
  return syncSchedules(
    deps.registry,
    schedules.map((s) => toScheduleSpec(s, deps.targets, now)),
  );
}

async function prepare(deps: ConfigServiceDeps, files: ConfigFiles) {
  const loaded = loadConfig(files, deps.env);
  if (!loaded.ok) return loaded;
  const errors = [
    ...checkSystemJobs(loaded.state, deps.systemJobs),
    ...(await checkResources(loaded.state, deps)),
  ];
  if (errors.length > 0) return { ok: false as const, errors };
  return loaded;
}

const failed = (env: string, mode: "plan" | "apply", errors: ConfigError[]): ConfigResult => ({
  env,
  mode,
  ok: false,
  errors,
  plan: null,
  revisionId: null,
  sync: null,
});
