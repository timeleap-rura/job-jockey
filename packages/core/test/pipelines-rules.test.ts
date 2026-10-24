import { describe, expect, test } from "vitest";
import type { NodeStatus } from "../src/pipelines/model.ts";
import { decideNode, decideNodes } from "../src/pipelines/rules.ts";

const decide = (triggerRule: "all_success" | "all_done" | "one_failed", upstream: NodeStatus[]) => {
  const statuses = new Map(upstream.map((s, i) => [`u${i}`, s]));
  return decideNode(
    { dependsOn: [...statuses.keys()], triggerRule },
    (id) => statuses.get(id) as NodeStatus,
  );
};

describe("decideNode", () => {
  test("all_success runs when every upstream succeeded, and fails as soon as one fails", () => {
    expect(decide("all_success", ["SUCCEEDED", "SUCCEEDED"])).toBe("run");
    expect(decide("all_success", ["SUCCEEDED", "RUNNING"])).toBeNull();
    for (const failed of ["FAILED", "TIMED_OUT", "ABORTED", "UPSTREAM_FAILED"] as const) {
      expect(decide("all_success", [failed, "RUNNING"])).toBe("UPSTREAM_FAILED");
    }
    expect(decide("all_success", ["SKIPPED", "SUCCEEDED"])).toBe("SKIPPED");
    expect(decide("all_success", ["SKIPPED", "PENDING"])).toBeNull();
  });

  test("all_done runs once every upstream finished, however it finished", () => {
    expect(decide("all_done", ["FAILED", "SKIPPED", "SUCCEEDED", "UPSTREAM_FAILED"])).toBe("run");
    expect(decide("all_done", ["FAILED", "RUNNING"])).toBeNull();
    expect(decide("all_done", ["PENDING"])).toBeNull();
  });

  test("one_failed runs as soon as one upstream fails, and is skipped when none did", () => {
    expect(decide("one_failed", ["TIMED_OUT", "RUNNING"])).toBe("run");
    expect(decide("one_failed", ["UPSTREAM_FAILED"])).toBe("run");
    expect(decide("one_failed", ["SUCCEEDED", "RUNNING"])).toBeNull();
    expect(decide("one_failed", ["SUCCEEDED", "SKIPPED"])).toBe("SKIPPED");
  });

  test("nodes without upstream run", () => {
    expect(decide("all_success", [])).toBe("run");
  });
});

describe("decideNodes", () => {
  const nodes = [
    { id: "a", dependsOn: [], triggerRule: "all_success" as const },
    { id: "b", dependsOn: ["a"], triggerRule: "all_success" as const },
    { id: "c", dependsOn: ["b"], triggerRule: "all_success" as const },
    { id: "on-failure", dependsOn: ["c"], triggerRule: "one_failed" as const },
    { id: "cleanup", dependsOn: ["c", "on-failure"], triggerRule: "all_done" as const },
  ];
  const statuses = (entries: Record<string, NodeStatus>) =>
    new Map(nodes.map((n) => [n.id, entries[n.id] ?? "PENDING"]));

  test("decides the roots, and nothing that waits for them", () => {
    expect(decideNodes(nodes, statuses({}))).toEqual(new Map([["a", "run"]]));
  });

  test("propagates failures down the graph in one pass", () => {
    expect(decideNodes(nodes, statuses({ a: "FAILED" }))).toEqual(
      new Map([
        ["b", "UPSTREAM_FAILED"],
        ["c", "UPSTREAM_FAILED"],
        ["on-failure", "run"],
      ]),
    );
  });

  test("propagates whatever order the nodes are listed in", () => {
    const reversed = [...nodes].reverse();
    expect(decideNodes(reversed, statuses({ a: "FAILED" }))).toEqual(
      new Map([
        ["b", "UPSTREAM_FAILED"],
        ["c", "UPSTREAM_FAILED"],
        ["on-failure", "run"],
      ]),
    );
  });

  test("propagates skips, and leaves decided nodes alone", () => {
    expect(
      decideNodes(nodes, statuses({ a: "SUCCEEDED", b: "SUCCEEDED", c: "SUCCEEDED" })),
    ).toEqual(
      new Map([
        ["on-failure", "SKIPPED"],
        ["cleanup", "run"],
      ]),
    );
    expect(decideNodes(nodes, statuses({ a: "RUNNING" }))).toEqual(new Map());
  });
});
