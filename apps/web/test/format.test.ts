import { create, type MessageInitShape } from "@bufbuild/protobuf";
import {
  ConcurrencyPolicy,
  ConcurrencySchema,
  ExecutionStatus,
  ExecutionStatusSchema,
  NodeStatus,
  NotificationEvent,
  NotificationSchema,
} from "@job-jockey/proto";
import { describe, expect, it } from "vitest";
import { layoutDag } from "../src/dag.ts";
import {
  describeConcurrency,
  describeNotifications,
  formatDuration,
  formatLogTime,
  formatSeconds,
  formatTime,
  isActive,
  overridableFields,
  runnerOf,
  statusLabel,
  statusTone,
  targetJson,
  valueJson,
} from "../src/format.ts";
import { job, ts } from "./support/console.tsx";

describe("format", () => {
  it("formats durations, running ones up to now", () => {
    const start = ts("2026-10-24T01:00:00.000Z");
    expect(formatDuration(undefined, undefined)).toBe("—");
    expect(formatDuration(start, ts("2026-10-24T01:00:00.400Z"))).toBe("0s");
    expect(formatDuration(start, ts("2026-10-24T01:00:59.000Z"))).toBe("59s");
    expect(formatDuration(start, ts("2026-10-24T01:02:00.000Z"))).toBe("2m");
    expect(formatDuration(start, ts("2026-10-24T03:00:07.000Z"))).toBe("2h 7s");
    expect(formatDuration(start, undefined, Date.parse("2026-10-24T01:01:01.000Z"))).toBe("1m 1s");
    // Clock skew between the recorded times never shows as negative.
    expect(formatDuration(start, ts("2026-10-24T00:59:59.000Z"))).toBe("0s");
    expect(formatSeconds(0)).toBe("0s");
    expect(formatSeconds(3661)).toBe("1h 1m 1s");
  });

  it("formats times and missing times", () => {
    expect(formatLogTime(Date.parse("2026-10-24T01:02:03.045Z"))).toMatch(/^\d\d:02:03\.045$/);
    expect(formatTime(undefined)).toBe("—");
    expect(formatTime(ts("2026-10-24T01:00:00.000Z"))).toMatch(/2026/);
  });

  it("gives each status a label and a tone", () => {
    const statuses = [
      NodeStatus.SUCCEEDED,
      NodeStatus.FAILED,
      NodeStatus.TIMED_OUT,
      NodeStatus.UPSTREAM_FAILED,
      NodeStatus.RUNNING,
      NodeStatus.PENDING,
      NodeStatus.ABORTED,
      NodeStatus.SKIPPED,
    ];
    expect(statuses.map(statusTone)).toEqual([
      "ok",
      "bad",
      "bad",
      "bad",
      "active",
      "muted",
      "muted",
      "muted",
    ]);
    expect(statusLabel(ExecutionStatus.TIMED_OUT)).toBe("TIMED_OUT");
    expect(isActive(ExecutionStatus.PENDING)).toBe(true);
    expect(isActive(NodeStatus.UPSTREAM_FAILED)).toBe(false);
  });

  it("labels executions and nodes with one enum (their numbers agree)", () => {
    for (const v of ExecutionStatusSchema.values) {
      expect(statusLabel(v.number as ExecutionStatus)).toBe(v.localName);
    }
  });
});

describe("layoutDag", () => {
  it("puts each node one column after its deepest upstream", () => {
    const layout = layoutDag([
      { id: "load", dependsOn: ["a", "b"] },
      { id: "a", dependsOn: [] },
      { id: "b", dependsOn: ["a"] },
      { id: "c", dependsOn: [] },
    ]);
    expect(layout.placed).toEqual([
      { id: "load", column: 2, row: 0 },
      { id: "a", column: 0, row: 0 },
      { id: "b", column: 1, row: 0 },
      { id: "c", column: 0, row: 1 },
    ]);
    expect(layout.edges).toEqual([
      { from: "a", to: "load" },
      { from: "b", to: "load" },
      { from: "a", to: "b" },
    ]);
    expect([layout.columns, layout.rows]).toEqual([3, 2]);
  });

  it("ignores unknown upstream nodes and does not loop on cycles", () => {
    const layout = layoutDag([
      { id: "a", dependsOn: ["b", "ghost"] },
      { id: "b", dependsOn: ["a"] },
    ]);
    expect(layout.placed.map((p) => p.id)).toEqual(["a", "b"]);
    expect(layout.edges).toHaveLength(2);
    expect(layoutDag([])).toEqual({ placed: [], edges: [], columns: 0, rows: 0 });
  });
});

describe("definitions", () => {
  it("describes notifications and concurrency", () => {
    expect(describeNotifications([])).toBe("none");
    expect(
      describeNotifications([
        create(NotificationSchema, {
          on: [NotificationEvent.FAILURE, NotificationEvent.TIMEOUT],
          destination: "alerts",
        }),
        create(NotificationSchema, {
          on: [NotificationEvent.LONG_RUNNING],
          destination: "team",
          longRunningAfterSeconds: 600,
        }),
      ]),
    ).toBe("failure, timeout → alerts; long_running (after 600s) → team");
    const concurrency = (init: MessageInitShape<typeof ConcurrencySchema>) =>
      create(ConcurrencySchema, init);
    expect(describeConcurrency(concurrency({ policy: ConcurrencyPolicy.SKIP, max: 2 }))).toBe(
      "skip (max 2)",
    );
    expect(
      describeConcurrency(
        concurrency({ policy: ConcurrencyPolicy.QUEUE, max: 1, maxWaitSeconds: 3600 }),
      ),
    ).toBe("queue (max 1, waits up to 3600s)");
    expect(describeConcurrency(undefined)).toBe("—");
  });

  it("names overridable fields, runners and targets as in config/", () => {
    const lambda = job();
    expect(overridableFields(lambda.manualRun)).toEqual(["input", "timeoutSeconds"]);
    expect(overridableFields(undefined)).toEqual([]);
    expect([runnerOf(lambda), targetJson(lambda)]).toEqual([
      "lambda",
      { functionArn: "arn:aws:lambda:ap-northeast-1:000000000000:function:extract" },
    ]);
    const none = job({ target: { case: undefined } });
    expect([runnerOf(none), targetJson(none)]).toEqual(["unknown", null]);
    expect(valueJson(undefined)).toBeNull();
  });
});
