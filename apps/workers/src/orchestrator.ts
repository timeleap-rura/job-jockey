// Receives the job-runner state machine's Execution Status Change events (an EventBridge rule in
// infra/modules/runner). Records final statuses that the state machine's own steps could not
// (stops, timeouts and failures outside those steps, docs/design.md §2.3), and advances the
// pipeline run of node executions: starts the downstream nodes that can run (§2.5), and queues the
// notifications of what finished (§2.7).
import { executionServiceFromEnv, notificationDepsFromEnv } from "@job-scheduler/core/aws";
import { type RecordedOutcome, recordWorkflowOutcome } from "@job-scheduler/core/executions";
import {
  type NotificationDeps,
  queueFinishedNotifications,
  type SweepResult,
} from "@job-scheduler/core/notifications";
import {
  type AdvanceResult,
  advanceAfterExecution,
  type PipelineDeps,
} from "@job-scheduler/core/pipelines";
import { z } from "zod";

const eventSchema = z.object({
  "detail-type": z.literal("Step Functions Execution Status Change"),
  detail: z.object({
    executionArn: z.string(),
    status: z.string(),
    input: z.string().nullish(),
    // Epoch milliseconds.
    stopDate: z.number().nullish(),
    error: z.string().nullish(),
    cause: z.string().nullish(),
  }),
});

export type OrchestratorDeps = PipelineDeps & { notifications: NotificationDeps | null };

export type OrchestratorResult = {
  recorded: RecordedOutcome | null;
  pipelineRun: (AdvanceResult & { pipelineRunId: string }) | null;
  notifications: SweepResult | null;
};

// Errors fail the invocation, and EventBridge invokes it again (the steps are idempotent).
export function createHandler(getDeps: () => OrchestratorDeps) {
  return async (event: unknown): Promise<OrchestratorResult> => {
    const parsed = eventSchema.safeParse(event);
    if (!parsed.success) throw new Error(`invalid event: ${z.prettifyError(parsed.error)}`);
    const { detail } = parsed.data;
    const deps = getDeps();
    const recorded = await recordWorkflowOutcome(deps.db, {
      executionArn: detail.executionArn,
      status: detail.status,
      input: detail.input ?? null,
      stopDate: detail.stopDate ? new Date(detail.stopDate) : null,
      error: detail.error ?? null,
      cause: detail.cause ?? null,
    });
    const pipelineRun = recorded ? await advanceAfterExecution(deps, recorded.executionId) : null;
    // Whatever finished: this execution, its pipeline run, and anything an earlier event left.
    const notifications = deps.notifications
      ? await queueFinishedNotifications(deps.notifications)
      : null;
    console.log(
      JSON.stringify({
        message: "workflow status",
        executionArn: detail.executionArn,
        workflowStatus: detail.status,
        recorded,
        pipelineRun,
        notifications,
      }),
    );
    return { recorded, pipelineRun, notifications };
  };
}

let deps: OrchestratorDeps | undefined;
export const handler = createHandler(() => {
  if (!deps) {
    const executions = executionServiceFromEnv();
    deps = { ...executions, notifications: notificationDepsFromEnv(process.env, executions.db) };
  }
  return deps;
});
