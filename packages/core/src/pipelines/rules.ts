// Which pending nodes of a pipeline run can be decided, from the statuses of their upstream nodes
// (triggerRule, docs/design.md §2.5).
import type { PipelineNode } from "../config/model.ts";
import { isFailedNode, isTerminalNode, type NodeStatus } from "./model.ts";

export type NodeDecision = "run" | "SKIPPED" | "UPSTREAM_FAILED";

export function decideNode(
  node: Pick<PipelineNode, "dependsOn" | "triggerRule">,
  statusOf: (nodeId: string) => NodeStatus,
): NodeDecision | null {
  const upstream = node.dependsOn.map(statusOf);
  const allDone = upstream.every(isTerminalNode);
  const anyFailed = upstream.some(isFailedNode);
  switch (node.triggerRule) {
    case "all_success":
      if (upstream.every((s) => s === "SUCCEEDED")) return "run";
      // Decided as soon as one upstream fails, without waiting for the others.
      if (anyFailed) return "UPSTREAM_FAILED";
      return allDone ? "SKIPPED" : null;
    case "all_done":
      return allDone ? "run" : null;
    case "one_failed":
      if (anyFailed) return "run";
      return allDone ? "SKIPPED" : null;
  }
}

// Decides every pending node that can be, including those downstream of nodes decided here
// (UPSTREAM_FAILED and SKIPPED propagate). Nodes to run are returned as "run"; the caller starts
// them. Nodes without dependsOn always run.
export function decideNodes(
  nodes: Pick<PipelineNode, "id" | "dependsOn" | "triggerRule">[],
  statuses: ReadonlyMap<string, NodeStatus>,
): Map<string, NodeDecision> {
  const current = new Map(statuses);
  const decided = new Map<string, NodeDecision>();
  let changed = true;
  while (changed) {
    changed = false;
    for (const node of nodes) {
      if (current.get(node.id) !== "PENDING") continue;
      const decision = decideNode(node, (id) => current.get(id) ?? "PENDING");
      if (!decision) continue;
      decided.set(node.id, decision);
      // A node about to run is not terminal yet.
      current.set(node.id, decision === "run" ? "RUNNING" : decision);
      changed = true;
    }
  }
  return decided;
}
