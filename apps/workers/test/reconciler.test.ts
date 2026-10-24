import { beforeEach, expect, test, vi } from "vitest";
import type { ReconcilerDeps } from "../src/reconciler.ts";

const syncFromDatabase = vi.fn();
const reconcileExecutions = vi.fn();
const configServiceFromEnv = vi.fn();
const executionServiceFromEnv = vi.fn();
vi.mock("@job-scheduler/core/config", () => ({ syncFromDatabase }));
vi.mock("@job-scheduler/core/executions", () => ({ reconcileExecutions }));
vi.mock("@job-scheduler/core/aws", () => ({ configServiceFromEnv, executionServiceFromEnv }));

const db = { db: true };
const config = { env: "dev", db };
const executions = { engine: true, db };
const deps = { config, executions } as unknown as ReconcilerDeps;
const synced = { created: ["a"], updated: [], deleted: [], failed: [] };
const checked = { finished: [{ executionId: "e1", status: "FAILED" }], failed: [] };

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  configServiceFromEnv.mockReturnValue(config);
  executionServiceFromEnv.mockReturnValue(executions);
  syncFromDatabase.mockResolvedValue(synced);
  reconcileExecutions.mockResolvedValue(checked);
  vi.spyOn(console, "log").mockImplementation(() => {});
});

test("syncs schedules and finishes stale executions, sharing one database client", async () => {
  const { handler } = await import("../src/reconciler.ts");
  expect(await handler()).toEqual({ schedules: synced, executions: checked });
  await handler();
  expect(syncFromDatabase).toHaveBeenCalledWith(config);
  expect(reconcileExecutions).toHaveBeenCalledWith(executions);
  expect(configServiceFromEnv).toHaveBeenCalledTimes(1);
  expect(executionServiceFromEnv).toHaveBeenCalledWith(process.env, db);
  expect(console.log).toHaveBeenCalledWith(
    JSON.stringify({ message: "reconciled schedules", ...synced }),
  );
  expect(console.log).toHaveBeenCalledWith(
    JSON.stringify({ message: "reconciled executions", ...checked }),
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
});
