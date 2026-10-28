// Executions of jobs: what the job-runner state machine passes between its states, and what is
// recorded about each run (docs/design.md §2.3).
import { z } from "zod";
import type { EcsTarget, LambdaTarget } from "../config/schema.ts";
import type { executionStatus } from "../db/schema.ts";

export type ExecutionStatus = (typeof executionStatus.enumValues)[number];

export const ACTIVE_STATUSES = ["PENDING", "RUNNING"] as const satisfies ExecutionStatus[];
export const isActive = (status: ExecutionStatus) =>
  (ACTIVE_STATUSES as readonly ExecutionStatus[]).includes(status);

// Input of the job-runner state machine. Schedules start it with the job and schedule ids; manual
// runs (and pipeline nodes) create the execution record first and pass its id.
export const runnerInputSchema = z.union([
  z.object({
    trigger: z.literal("scheduled"),
    jobId: z.uuid(),
    scheduleId: z.uuid(),
    scheduledAt: z.string().optional(),
  }),
  z.object({ trigger: z.enum(["manual", "pipeline"]), executionId: z.uuid() }),
]);
export type RunnerInput = z.infer<typeof runnerInputSchema>;

// One-shot overrides of a manual run (only the fields the job lists in manualRun.overridable).
export type RunOverride = { input?: Record<string, unknown>; timeoutSeconds?: number };

export type RetryPolicy = { maxAttempts: number; intervalSeconds: number; backoffRate: number };

// The job definition as this execution used it (after merging schedule input and overrides).
export type JobSnapshot = {
  jobName: string;
  input: Record<string, unknown>;
  timeoutSeconds: number;
  retry: RetryPolicy;
  // Lambda: the function's log group unless the job sets one. ECS: only when the job sets one;
  // otherwise it comes from the task definition.
  logGroup: string | null;
} & ({ runner: "lambda"; target: LambdaTarget } | { runner: "ecs"; target: EcsTarget });

// One try of the job (the first run plus retries).
export type Attempt = {
  attempt: number;
  status: "SUCCEEDED" | "FAILED" | "TIMED_OUT";
  startedAt: string;
  finishedAt: string;
  error: ExecutionErrorInfo | null;
  // To find the attempt's logs. The RequestId is only known when the invocation succeeded on AWS.
  requestId: string | null;
  taskArn: string | null;
};

export type ExecutionErrorInfo = { error: string; cause: string | null };

// What a Lambda job receives.
export type JobPayload = {
  input: Record<string, unknown>;
  context: {
    executionId: string;
    jobName: string;
    trigger: "scheduled" | "manual" | "pipeline";
    scheduledAt: string | null;
    attempt: number;
    // Set when the execution is a node of a pipeline run.
    pipelineRunId: string | null;
    nodeId: string | null;
    // W3C traceparent of this attempt's span (docs/design.md §2.11).
    traceparent: string;
  };
};

// The state of the job-runner state machine between its states. `action` decides whether the job
// runs (or waits `waitSeconds` for a slot and is prepared again); `outcome` is set after each
// attempt.
export type RunState = {
  executionId: string;
  action: "run" | "skip" | "wait";
  runner?: "lambda" | "ecs";
  timeoutSeconds?: number;
  attempt?: number;
  lambda?: { functionArn: string; payload: JobPayload };
  ecs?: {
    cluster: string;
    taskDefinition: string;
    container: string;
    subnets: string[];
    securityGroups: string[];
    assignPublicIp: "ENABLED" | "DISABLED";
    // So that the tasks of an execution can be found while they run (for their logs): the task group
    // (ecsTaskGroup). Not startedBy, which the ECS integration of Step Functions does not take.
    group: string;
    // Passed as is to the ECS integration of Step Functions, which uses these key names.
    environment: { Name: string; Value: string }[];
  };
  outcome?: "succeeded" | "retry" | "failed";
  waitSeconds?: number;
  error?: string;
  cause?: string;
};

// The ECS task group of an execution's tasks.
export function ecsTaskGroup(executionId: string) {
  return `job-jockey:${executionId}`;
}
