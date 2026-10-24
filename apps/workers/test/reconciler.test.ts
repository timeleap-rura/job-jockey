import { beforeEach, expect, test, vi } from "vitest";
import type { ReconcilerDeps } from "../src/reconciler.ts";

const syncFromDatabase = vi.fn();
const reconcileExecutions = vi.fn();
const reconcilePipelineRuns = vi.fn();
const configServiceFromEnv = vi.fn();
const executionServiceFromEnv = vi.fn();
const notificationDepsFromEnv = vi.fn();
const queueFinishedNotifications = vi.fn();
const queueLongRunningNotifications = vi.fn();
vi.mock("@job-scheduler/core/config", () => ({ syncFromDatabase }));
vi.mock("@job-scheduler/core/executions", () => ({ reconcileExecutions }));
vi.mock("@job-scheduler/core/pipelines", () => ({ reconcilePipelineRuns }));
vi.mock("@job-scheduler/core/aws", () => ({
  configServiceFromEnv,
  executionServiceFromEnv,
  notificationDepsFromEnv,
}));
vi.mock("@job-scheduler/core/notifications", () => ({
  queueFinishedNotifications,
  queueLongRunningNotifications,
}));

const db = { db: true };
const config = { env: "dev", db };
const executions = { engine: true, db };
const notifications = { db, queue: true, consoleUrl: "https://jobs" };
const deps = { config, executions, notifications: null } as unknown as ReconcilerDeps;
const synced = { created: ["a"], updated: [], deleted: [], failed: [] };
const checked = { finished: [{ executionId: "e1", status: "FAILED" }], failed: [] };
const advanced = { finished: [{ pipelineRunId: "r1", status: "TIMED_OUT" }], failed: [] };

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  configServiceFromEnv.mockReturnValue(config);
  executionServiceFromEnv.mockReturnValue(executions);
  syncFromDatabase.mockResolvedValue(synced);
  reconcileExecutions.mockResolvedValue(checked);
  reconcilePipelineRuns.mockResolvedValue(advanced);
  notificationDepsFromEnv.mockReturnValue(notifications);
  queueFinishedNotifications.mockResolvedValue({ claimed: 2, queued: 1 });
  queueLongRunningNotifications.mockResolvedValue({ claimed: 1, queued: 1 });
  vi.spyOn(console, "log").mockImplementation(() => {});
});

test("syncs schedules, finishes stale executions and advances pipeline runs, sharing one database client", async () => {
  const { handler } = await import("../src/reconciler.ts");
  expect(await handler()).toEqual({
    schedules: synced,
    executions: checked,
    pipelineRuns: advanced,
    notifications: {
      finished: { claimed: 2, queued: 1 },
      longRunning: { claimed: 1, queued: 1 },
    },
  });
  expect(notificationDepsFromEnv).toHaveBeenCalledWith(process.env, db);
  expect(queueFinishedNotifications).toHaveBeenCalledWith(notifications);
  // After the runs it may have finished.
  expect(reconcilePipelineRuns.mock.invocationCallOrder[0]).toBeLessThan(
    queueFinishedNotifications.mock.invocationCallOrder[0] as number,
  );
  await handler();
  expect(syncFromDatabase).toHaveBeenCalledWith(config);
  expect(reconcileExecutions).toHaveBeenCalledWith(executions);
  expect(reconcilePipelineRuns).toHaveBeenCalledWith(executions);
  // Pipeline runs see the node executions finished before them.
  expect(reconcileExecutions.mock.invocationCallOrder[0]).toBeLessThan(
    reconcilePipelineRuns.mock.invocationCallOrder[0] as number,
  );
  expect(configServiceFromEnv).toHaveBeenCalledTimes(1);
  expect(executionServiceFromEnv).toHaveBeenCalledWith(process.env, db);
  expect(console.log).toHaveBeenCalledWith(
    JSON.stringify({ message: "reconciled schedules", ...synced }),
  );
  expect(console.log).toHaveBeenCalledWith(
    JSON.stringify({ message: "reconciled executions", ...checked }),
  );
  expect(console.log).toHaveBeenCalledWith(
    JSON.stringify({ message: "reconciled pipeline runs", ...advanced }),
  );
});

test("fails the invocation when a schedule or an execution could not be handled", async () => {
  const { createHandler } = await import("../src/reconciler.ts");
  syncFromDatabase.mockResolvedValue({
    ...synced,
    failed: [{ name: "a", action: "create", message: "denied" }],
  });
  await expect(createHandler(() => deps)()).rejects.toThrow(
    'failed to sync 1 schedule(s): [{"name":"a"',
  );
  syncFromDatabase.mockResolvedValue(synced);
  reconcileExecutions.mockResolvedValue({
    finished: [],
    failed: [{ executionId: "e2", message: "throttled" }],
  });
  await expect(createHandler(() => deps)()).rejects.toThrow(
    'failed to check 1 execution(s): [{"executionId":"e2"',
  );
  reconcileExecutions.mockResolvedValue(checked);
  reconcilePipelineRuns.mockResolvedValue({
    finished: [],
    failed: [{ pipelineRunId: "r2", message: "denied" }],
  });
  await expect(createHandler(() => deps)()).rejects.toThrow(
    'failed to check 1 pipeline run(s): [{"pipelineRunId":"r2"',
  );
});

test("skips notifications when they are not configured", async () => {
  const { createHandler } = await import("../src/reconciler.ts");
  expect((await createHandler(() => deps)()).notifications).toBeNull();
  expect(queueFinishedNotifications).not.toHaveBeenCalled();
});
