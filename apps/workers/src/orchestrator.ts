// Receives the job-runner state machine's Execution Status Change events (an EventBridge rule in
// infra/modules/runner) and records final statuses that the state machine's own steps could not:
// stops, timeouts and failures outside those steps (docs/design.md §2.3). Pipelines (milestone 4)
// and notifications (milestone 6) hook in here.
import { createDb, type Db, dbConfigFromEnv } from "@job-scheduler/core/db";
import { type RecordedOutcome, recordWorkflowOutcome } from "@job-scheduler/core/executions";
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

export function createHandler(getDb: () => Db) {
  return async (event: unknown): Promise<RecordedOutcome | null> => {
    const parsed = eventSchema.safeParse(event);
    if (!parsed.success) throw new Error(`invalid event: ${z.prettifyError(parsed.error)}`);
    const { detail } = parsed.data;
    const recorded = await recordWorkflowOutcome(getDb(), {
      executionArn: detail.executionArn,
      status: detail.status,
      input: detail.input ?? null,
      stopDate: detail.stopDate ? new Date(detail.stopDate) : null,
      error: detail.error ?? null,
      cause: detail.cause ?? null,
    });
    console.log(
      JSON.stringify({
        message: "workflow status",
        executionArn: detail.executionArn,
        workflowStatus: detail.status,
        recorded,
      }),
    );
    return recorded;
  };
}

let db: Db | undefined;
export const handler = createHandler(() => (db ??= createDb(dbConfigFromEnv())));
