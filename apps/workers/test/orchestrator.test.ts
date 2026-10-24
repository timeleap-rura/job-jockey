import { beforeEach, expect, test, vi } from "vitest";

const recordWorkflowOutcome = vi.fn();
const advanceAfterExecution = vi.fn();
const executionServiceFromEnv = vi.fn();
const notificationDepsFromEnv = vi.fn();
const queueFinishedNotifications = vi.fn();
vi.mock("@job-scheduler/core/executions", () => ({ recordWorkflowOutcome }));
vi.mock("@job-scheduler/core/pipelines", () => ({ advanceAfterExecution }));
vi.mock("@job-scheduler/core/aws", () => ({ executionServiceFromEnv, notificationDepsFromEnv }));
vi.mock("@job-scheduler/core/notifications", () => ({ queueFinishedNotifications }));

const db = { db: true };
const deps = { db, engine: true };
const notifications = { db, queue: true, consoleUrl: "https://jobs" };
const event = (detail: object) => ({
  version: "0",
  source: "aws.states",
  "detail-type": "Step Functions Execution Status Change",
  detail: { executionArn: "arn:e", status: "ABORTED", ...detail },
});

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  executionServiceFromEnv.mockReturnValue(deps);
  notificationDepsFromEnv.mockReturnValue(null);
  queueFinishedNotifications.mockResolvedValue({ claimed: 1, queued: 2 });
  advanceAfterExecution.mockResolvedValue(null);
  vi.spyOn(console, "log").mockImplementation(() => {});
});

test("records the outcome of a status change", async () => {
  const recorded = { executionId: "e1", status: "ABORTED", changed: true };
  recordWorkflowOutcome.mockResolvedValue(recorded);
  const { handler } = await import("../src/orchestrator.ts");
  expect(
    await handler(
      event({ input: '{"a":1}', stopDate: 1_792_810_800_000, error: "E", cause: "stopped" }),
    ),
  ).toEqual({ recorded, pipelineRun: null, notifications: null });
  expect(recordWorkflowOutcome).toHaveBeenCalledWith(db, {
    executionArn: "arn:e",
    status: "ABORTED",
    input: '{"a":1}',
    stopDate: new Date(1_792_810_800_000),
    error: "E",
    cause: "stopped",
  });
  expect(advanceAfterExecution).toHaveBeenCalledWith({ ...deps, notifications: null }, "e1");
  expect(queueFinishedNotifications).not.toHaveBeenCalled();
  expect(console.log).toHaveBeenCalledWith(
    JSON.stringify({
      message: "workflow status",
      executionArn: "arn:e",
      workflowStatus: "ABORTED",
      recorded,
      pipelineRun: null,
      notifications: null,
    }),
  );
});

test("queues the notifications of what finished, when notifications are configured", async () => {
  notificationDepsFromEnv.mockReturnValue(notifications);
  recordWorkflowOutcome.mockResolvedValue({ executionId: "e1", status: "FAILED", changed: true });
  const { handler } = await import("../src/orchestrator.ts");
  expect((await handler(event({ status: "FAILED" }))).notifications).toEqual({
    claimed: 1,
    queued: 2,
  });
  expect(notificationDepsFromEnv).toHaveBeenCalledWith(process.env, db);
  expect(queueFinishedNotifications).toHaveBeenCalledWith(notifications);
});

test("advances the pipeline run of a node execution, also when its status was recorded before", async () => {
  const recorded = { executionId: "e2", status: "SUCCEEDED", changed: false };
  const pipelineRun = { pipelineRunId: "r1", status: "RUNNING", toStart: ["e3"] };
  recordWorkflowOutcome.mockResolvedValue(recorded);
  advanceAfterExecution.mockResolvedValue(pipelineRun);
  const { handler } = await import("../src/orchestrator.ts");
  expect(await handler(event({ status: "SUCCEEDED" }))).toEqual({
    recorded,
    pipelineRun,
    notifications: null,
  });
});

test("passes missing fields as null, and advances nothing for workflows that are not ours", async () => {
  recordWorkflowOutcome.mockResolvedValue(null);
  const { handler } = await import("../src/orchestrator.ts");
  await handler(event({ status: "RUNNING", input: null, stopDate: null }));
  await handler(event({ status: "RUNNING" }));
  expect(recordWorkflowOutcome).toHaveBeenLastCalledWith(db, {
    executionArn: "arn:e",
    status: "RUNNING",
    input: null,
    stopDate: null,
    error: null,
    cause: null,
  });
  expect(advanceAfterExecution).not.toHaveBeenCalled();
  expect(executionServiceFromEnv).toHaveBeenCalledTimes(1);
});

test("rejects other events", async () => {
  const { handler } = await import("../src/orchestrator.ts");
  await expect(handler({ "detail-type": "Scheduled Event", detail: {} })).rejects.toThrow(
    "invalid event",
  );
});
