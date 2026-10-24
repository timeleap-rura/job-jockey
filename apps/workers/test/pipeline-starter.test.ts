import { beforeEach, expect, test, vi } from "vitest";

const startScheduledRun = vi.fn();
const executionServiceFromEnv = vi.fn();
vi.mock("@job-scheduler/core/pipelines", async (original) => ({
  starterInputSchema: (await original<typeof import("@job-scheduler/core/pipelines")>())
    .starterInputSchema,
  startScheduledRun,
}));
vi.mock("@job-scheduler/core/aws", () => ({ executionServiceFromEnv }));

const deps = { db: true, engine: true };

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  executionServiceFromEnv.mockReturnValue(deps);
  vi.spyOn(console, "log").mockImplementation(() => {});
});

test("starts the scheduled run with the input from EventBridge Scheduler", async () => {
  const started = { pipelineRunId: "r1", created: true, status: "RUNNING" };
  startScheduledRun.mockResolvedValue(started);
  const { handler } = await import("../src/pipeline-starter.ts");
  const input = {
    trigger: "scheduled",
    pipelineId: crypto.randomUUID(),
    scheduleId: crypto.randomUUID(),
    scheduledAt: "2026-10-24T02:00:00Z",
  };
  expect(await handler(input)).toEqual(started);
  await handler(input);
  expect(startScheduledRun).toHaveBeenCalledWith(deps, input);
  expect(executionServiceFromEnv).toHaveBeenCalledTimes(1);
  expect(console.log).toHaveBeenCalledWith(
    JSON.stringify({ message: "pipeline run started", ...started }),
  );
});

test("fails the invocation when the run cannot be started", async () => {
  startScheduledRun.mockRejectedValue(new Error("pipeline has been deleted"));
  const { handler } = await import("../src/pipeline-starter.ts");
  await expect(
    handler({
      trigger: "scheduled",
      pipelineId: crypto.randomUUID(),
      scheduleId: crypto.randomUUID(),
    }),
  ).rejects.toThrow("pipeline has been deleted");
});

test("rejects other events before reading its settings", async () => {
  const { handler } = await import("../src/pipeline-starter.ts");
  await expect(handler({ trigger: "manual" })).rejects.toThrow("invalid event");
  expect(executionServiceFromEnv).not.toHaveBeenCalled();
});
