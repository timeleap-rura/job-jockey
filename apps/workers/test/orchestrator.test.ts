import { beforeEach, expect, test, vi } from "vitest";

const recordWorkflowOutcome = vi.fn();
const createDb = vi.fn();
const dbConfigFromEnv = vi.fn();
vi.mock("@job-scheduler/core/executions", () => ({ recordWorkflowOutcome }));
vi.mock("@job-scheduler/core/db", () => ({ createDb, dbConfigFromEnv }));

const db = { db: true };
const event = (detail: object) => ({
  version: "0",
  source: "aws.states",
  "detail-type": "Step Functions Execution Status Change",
  detail: { executionArn: "arn:e", status: "ABORTED", ...detail },
});

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  createDb.mockReturnValue(db);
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
  ).toEqual(recorded);
  expect(recordWorkflowOutcome).toHaveBeenCalledWith(db, {
    executionArn: "arn:e",
    status: "ABORTED",
    input: '{"a":1}',
    stopDate: new Date(1_792_810_800_000),
    error: "E",
    cause: "stopped",
  });
  expect(console.log).toHaveBeenCalledWith(
    JSON.stringify({
      message: "workflow status",
      executionArn: "arn:e",
      workflowStatus: "ABORTED",
      recorded,
    }),
  );
});

test("passes missing fields as null", async () => {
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
  expect(createDb).toHaveBeenCalledTimes(1);
});

test("rejects other events", async () => {
  const { handler } = await import("../src/orchestrator.ts");
  await expect(handler({ "detail-type": "Scheduled Event", detail: {} })).rejects.toThrow(
    "invalid event",
  );
});
