// Pipeline runs: a DAG of nodes, each run as an execution of the job-runner state machine. The
// state of each node is kept in the database and advanced by the orchestrator as node executions
// finish (docs/design.md §2.5).
import { z } from "zod";
import type { PipelineNode } from "../config/model.ts";
import type { pipelineNodeStatus } from "../db/schema.ts";
import type { ExecutionStatus } from "../executions/model.ts";

export type NodeStatus = (typeof pipelineNodeStatus.enumValues)[number];

// Input of the pipeline-starter Lambda, from EventBridge Scheduler (config/sync.ts).
export const starterInputSchema = z.object({
  trigger: z.literal("scheduled"),
  pipelineId: z.uuid(),
  scheduleId: z.uuid(),
  scheduledAt: z.string().optional(),
});
export type StarterInput = z.infer<typeof starterInputSchema>;

// The pipeline definition as the run used it. Jobs are resolved to ids when the run starts.
export type PipelineSnapshot = {
  pipelineName: string;
  // A schedule's input, then a manual run's override. Merged over each node's input.
  input: Record<string, unknown>;
  timeoutSeconds: number;
  nodes: (PipelineNode & { jobId: string })[];
};

export const TERMINAL_NODE_STATUSES = [
  "SUCCEEDED",
  "FAILED",
  "TIMED_OUT",
  "ABORTED",
  "SKIPPED",
  "UPSTREAM_FAILED",
] as const satisfies NodeStatus[];

// What counts as a failed upstream for triggerRule, and fails the run. SKIPPED does neither: the
// node's job skipped it (concurrency policy) or its triggerRule did not apply.
export const FAILED_NODE_STATUSES = [
  "FAILED",
  "TIMED_OUT",
  "ABORTED",
  "UPSTREAM_FAILED",
] as const satisfies NodeStatus[];

export const isTerminalNode = (status: NodeStatus) =>
  (TERMINAL_NODE_STATUSES as readonly NodeStatus[]).includes(status);
export const isFailedNode = (status: NodeStatus) =>
  (FAILED_NODE_STATUSES as readonly NodeStatus[]).includes(status);

// A node takes the final status of its execution.
export const nodeStatusOf = (status: ExecutionStatus): NodeStatus =>
  status === "PENDING" ? "RUNNING" : status;
