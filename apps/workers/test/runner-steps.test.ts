import { beforeEach, expect, test, vi } from "vitest";

const prepareRun = vi.fn();
const finishAttempt = vi.fn();
const createDb = vi.fn();
const dbConfigFromEnv = vi.fn();
vi.mock("@job-scheduler/core/executions", () => ({ prepareRun, finishAttempt }));
vi.mock("@job-scheduler/core/db", () => ({ createDb, dbConfigFromEnv }));

const db = { db: true };
const executionId = "8d6e6c3e-6f4b-4a4e-9a4c-2b3f0c1d2e3f";

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  createDb.mockReturnValue(db);
  dbConfigFromEnv.mockReturnValue({ driver: "postgres", url: "x" });
});

test("prepare resolves the run from the execution's input", async () => {
  prepareRun.mockResolvedValue({ executionId, action: "skip" });
  const { handler } = await import("../src/runner-steps.ts");
  const input = { trigger: "manual", executionId };
  expect(await handler({ step: "prepare", input, executionArn: "arn:x" })).toEqual({
    executionId,
    action: "skip",
  });
  await handler({ step: "prepare", input, executionArn: "arn:x", executionStartedAt: "t" });
  expect(prepareRun).toHaveBeenCalledWith(db, { input, executionArn: "arn:x" });
  expect(prepareRun).toHaveBeenLastCalledWith(db, {
    input,
    executionArn: "arn:x",
    executionStartedAt: "t",
  });
  expect(createDb).toHaveBeenCalledTimes(1);
});

test("finish_attempt passes the whole state through", async () => {
  finishAttempt.mockResolvedValue({ executionId, action: "run", outcome: "succeeded" });
  const { handler } = await import("../src/runner-steps.ts");
  const state = { executionId, action: "run", attempt: 1, result: { Payload: 1 } };
  expect(await handler({ step: "finish_attempt", state })).toMatchObject({ outcome: "succeeded" });
  expect(finishAttempt).toHaveBeenCalledWith(db, state);
});

test("rejects events it does not know", async () => {
  const { handler } = await import("../src/runner-steps.ts");
  await expect(handler({ step: "other" })).rejects.toThrow("invalid event");
  await expect(
    handler({ step: "finish_attempt", state: { executionId: "x", action: "run" } }),
  ).rejects.toThrow("invalid event");
  expect(prepareRun).not.toHaveBeenCalled();
});
