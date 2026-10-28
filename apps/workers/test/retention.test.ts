import type { RetentionSettings } from "@job-jockey/core/retention";
import { beforeEach, expect, test, vi } from "vitest";

const applyRetention = vi.fn();
const retentionDepsFromEnv = vi.fn();
const retentionSettingsFromEnv = vi.fn();
vi.mock("@job-jockey/core/retention", () => ({ applyRetention }));
vi.mock("@job-jockey/core/aws", () => ({ retentionDepsFromEnv, retentionSettingsFromEnv }));

const deps = { db: true, archive: true };
const settings: RetentionSettings = { executionRetentionDays: 30, idempotencyKeyRetentionDays: 2 };
const result = { idempotencyKeys: 1, pipelineRuns: 2, executions: 5, objects: 4, done: true };
const now = new Date("2026-10-28T00:00:00Z");

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  retentionDepsFromEnv.mockReturnValue(deps);
  retentionSettingsFromEnv.mockReturnValue(settings);
  applyRetention.mockResolvedValue(result);
  vi.spyOn(console, "log").mockImplementation(() => {});
});

test("applies the retention periods from the environment, creating the dependencies once", async () => {
  const { handler } = await import("../src/retention.ts");
  expect(await handler({})).toEqual(result);
  await handler({});
  expect(retentionDepsFromEnv).toHaveBeenCalledTimes(1);
  expect(applyRetention).toHaveBeenCalledWith(deps, expect.objectContaining(settings));
  expect(console.log).toHaveBeenCalledWith(
    JSON.stringify({
      message: "applied retention",
      ...settings,
      ...result,
    }),
  );
});

test("stops starting batches a minute before the Lambda times out", async () => {
  const { createHandler } = await import("../src/retention.ts");
  let remaining = 120_000;
  await createHandler(
    () => deps as never,
    settings,
    () => now,
  )({}, { getRemainingTimeInMillis: () => remaining });
  const { shouldStop, ...options } = applyRetention.mock.calls[0]?.[1] ?? {};
  expect(options).toEqual({ now, ...settings });
  expect(shouldStop()).toBe(false);
  remaining = 59_000;
  expect(shouldStop()).toBe(true);
});

test("fails the invocation when retention fails", async () => {
  const { createHandler } = await import("../src/retention.ts");
  applyRetention.mockRejectedValue(new Error("denied"));
  await expect(createHandler(() => deps as never, settings)({})).rejects.toThrow("denied");
});
