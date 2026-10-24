// Starts a scheduled pipeline run: EventBridge Scheduler invokes it with the pipeline and schedule
// ids (config/sync.ts). Records the run and its nodes, and starts the nodes without upstream
// (docs/design.md §2.5).
import { executionServiceFromEnv } from "@job-scheduler/core/aws";
import {
  type PipelineDeps,
  type StartedRun,
  starterInputSchema,
  startScheduledRun,
} from "@job-scheduler/core/pipelines";
import { z } from "zod";

// Errors fail the invocation, and Lambda retries it (a repeated start finds the first run).
export function createHandler(getDeps: () => PipelineDeps) {
  return async (event: unknown): Promise<StartedRun> => {
    const parsed = starterInputSchema.safeParse(event);
    if (!parsed.success) throw new Error(`invalid event: ${z.prettifyError(parsed.error)}`);
    const started = await startScheduledRun(getDeps(), parsed.data);
    console.log(JSON.stringify({ message: "pipeline run started", ...started }));
    return started;
  };
}

let deps: PipelineDeps | undefined;
export const handler = createHandler(() => (deps ??= executionServiceFromEnv()));
