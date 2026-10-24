import { describe, expect, it } from "vitest";
import { layoutDag } from "../src/dag.ts";
import {
  describeConcurrency,
  describeNotifications,
  formatDuration,
  formatLogTime,
  formatTime,
  isActive,
  statusTone,
} from "../src/format.ts";

describe("format", () => {
  it("formats durations, running ones up to now", () => {
    const start = "2026-10-24T01:00:00.000Z";
    expect(formatDuration(null, null)).toBe("—");
    expect(formatDuration(start, "2026-10-24T01:00:00.400Z")).toBe("0s");
    expect(formatDuration(start, "2026-10-24T01:00:59.000Z")).toBe("59s");
    expect(formatDuration(start, "2026-10-24T01:02:00.000Z")).toBe("2m");
    expect(formatDuration(start, "2026-10-24T03:00:07.000Z")).toBe("2h 7s");
    expect(formatDuration(start, null, Date.parse("2026-10-24T01:01:01.000Z"))).toBe("1m 1s");
    // Clock skew between the recorded times never shows as negative.
    expect(formatDuration(start, "2026-10-24T00:59:59.000Z")).toBe("0s");
  });

  it("formats times and missing times", () => {
    expect(formatLogTime(Date.parse("2026-10-24T01:02:03.045Z"))).toMatch(/^\d\d:02:03\.045$/);
    expect(formatTime(null)).toBe("—");
    expect(formatTime("2026-10-24T01:00:00.000Z")).toMatch(/2026/);
  });

  it("gives each status a tone", () => {
    expect(
      [
        "SUCCEEDED",
        "FAILED",
        "TIMED_OUT",
        "UPSTREAM_FAILED",
        "RUNNING",
        "PENDING",
        "ABORTED",
        "SKIPPED",
      ].map((s) => statusTone(s as never)),
    ).toEqual(["ok", "bad", "bad", "bad", "active", "muted", "muted", "muted"]);
    expect(isActive("PENDING")).toBe(true);
    expect(isActive("UPSTREAM_FAILED")).toBe(false);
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
        { on: ["failure", "timeout"], destination: "alerts" },
        { on: ["long_running"], destination: "team", longRunningAfterSeconds: 600 },
      ]),
    ).toBe("failure, timeout → alerts; long_running (after 600s) → team");
    expect(describeConcurrency({ policy: "skip", max: 2 })).toBe("skip (max 2)");
    expect(describeConcurrency({ policy: "queue", max: 1, maxWaitSeconds: 3600 })).toBe(
      "queue (max 1, waits up to 3600s)",
    );
  });
});
