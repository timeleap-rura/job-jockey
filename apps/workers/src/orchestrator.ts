// Receives the job-runner state machine's Execution Status Change events (an EventBridge rule in
// infra/modules/runner). Records final statuses that the state machine's own steps could not
// (stops, timeouts and failures outside those steps, docs/design.md §2.3), and advances the
// pipeline run of node executions: starts the downstream nodes that can run (§2.5). Notifications
// (milestone 6) hook in here.
import { executionServiceFromEnv } from "@job-scheduler/core/aws";
import { type RecordedOutcome, recordWorkflowOutcome } from "@job-scheduler/core/executions";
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

export type OrchestratorResult = {
  recorded: RecordedOutcome | null;
  pipelineRun: (AdvanceResult & { pipelineRunId: string }) | null;
};

// Errors fail the invocation, and EventBridge invokes it again (the steps are idempotent).
export function createHandler(getDeps: () => PipelineDeps) {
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
    console.log(
      JSON.stringify({
        message: "workflow status",
        executionArn: detail.executionArn,
        workflowStatus: detail.status,
        recorded,
        pipelineRun,
      }),
    );
    return { recorded, pipelineRun };
  };
}

let deps: PipelineDeps | undefined;
export const handler = createHandler(() => (deps ??= executionServiceFromEnv()));
