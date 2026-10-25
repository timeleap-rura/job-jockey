// The Lambda steps of the job-runner state machine (infra/modules/runner): Prepare, and the step
// after each attempt of the job (docs/design.md §2.3). Step Functions passes the state as is.
import { createDb, type Db, dbConfigFromEnv } from "@job-jockey/core/db";
import { finishAttempt, prepareRun, type RunState } from "@job-jockey/core/executions";
import { withTelemetry } from "@job-jockey/core/telemetry/sdk";
import { z } from "zod";

const eventSchema = z.discriminatedUnion("step", [
  // input: the execution's input. executionArn / executionStartedAt: $$.Execution.Id / StartTime.
  z.object({
    step: z.literal("prepare"),
    input: z.unknown(),
    executionArn: z.string().min(1),
    executionStartedAt: z.string().optional(),
  }),
  z.object({
    step: z.literal("finish_attempt"),
    state: z.looseObject({ executionId: z.uuid(), action: z.literal("run") }),
  }),
]);

export function createHandler(getDb: () => Db) {
  return async (event: unknown): Promise<RunState> => {
    const parsed = eventSchema.safeParse(event);
    if (!parsed.success) throw new Error(`invalid event: ${z.prettifyError(parsed.error)}`);
    const request = parsed.data;
    if (request.step === "prepare") {
      const { step: _, ...prepare } = request;
      return prepareRun(getDb(), prepare);
    }
    return finishAttempt(getDb(), request.state as Parameters<typeof finishAttempt>[1]);
  };
}

let db: Db | undefined;
export const handler = withTelemetry(
  "job-jockey-runner-steps",
  createHandler(() => (db ??= createDb(dbConfigFromEnv()))),
);
