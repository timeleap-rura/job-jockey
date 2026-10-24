import type { ConfigServiceDeps } from "@job-scheduler/core/config";
import { beforeEach, expect, test, vi } from "vitest";

const syncFromDatabase = vi.fn();
const configServiceFromEnv = vi.fn();
vi.mock("@job-scheduler/core/config", () => ({ syncFromDatabase }));
vi.mock("@job-scheduler/core/aws", () => ({ configServiceFromEnv }));

const deps = { env: "dev" } as ConfigServiceDeps;
const ok = { created: ["a"], updated: [], deleted: [], failed: [] };

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  configServiceFromEnv.mockReturnValue(deps);
  vi.spyOn(console, "log").mockImplementation(() => {});
});

test("syncs from the database and logs the result", async () => {
  syncFromDatabase.mockResolvedValue(ok);
  const { handler } = await import("../src/reconciler.ts");
  expect(await handler()).toEqual(ok);
  await handler();
  expect(syncFromDatabase).toHaveBeenCalledWith(deps);
  expect(configServiceFromEnv).toHaveBeenCalledTimes(1);
  expect(console.log).toHaveBeenCalledWith(
    JSON.stringify({ message: "reconciled schedules", ...ok }),
  );
});

test("fails the invocation when a schedule could not be synced", async () => {
  syncFromDatabase.mockResolvedValue({
    ...ok,
    failed: [{ name: "a", action: "create", message: "denied" }],
  });
  const { createHandler } = await import("../src/reconciler.ts");
  await expect(createHandler(() => deps)()).rejects.toThrow(
    'failed to sync 1 schedule(s): [{"name":"a"',
  );
});
