// Runs periodically and repairs what events and API calls may have missed (docs/design.md §2):
// makes EventBridge Scheduler match the database again (syncs that failed during config apply,
// schedules changed by hand), finishes executions whose final status was never recorded, and
// advances pipeline runs (timeouts, missed events, nodes that did not start), and queues
// notifications (finished runs nothing notified yet, long running ones).
import {
  configServiceFromEnv,
  executionServiceFromEnv,
  notificationDepsFromEnv,
} from "@job-jockey/core/aws";
import { type ConfigServiceDeps, type SyncResult, syncFromDatabase } from "@job-jockey/core/config";
import {
  type ExecutionServiceDeps,
  type ReconcileExecutionsResult,
  reconcileExecutions,
} from "@job-jockey/core/executions";
import {
  type NotificationDeps,
  queueFinishedNotifications,
  queueLongRunningNotifications,
  type SweepResult,
} from "@job-jockey/core/notifications";
import {
  type ReconcilePipelineRunsResult,
  reconcilePipelineRuns,
} from "@job-jockey/core/pipelines";
import { tracer } from "@job-jockey/core/telemetry";
import { withTelemetry } from "@job-jockey/core/telemetry/sdk";
import { SpanStatusCode } from "@opentelemetry/api";

export type ReconcilerDeps = {
  config: ConfigServiceDeps;
  executions: ExecutionServiceDeps;
  notifications: NotificationDeps | null;
};
export type ReconcilerResult = {
  schedules: SyncResult;
  executions: ReconcileExecutionsResult;
  pipelineRuns: ReconcilePipelineRunsResult;
  notifications: { finished: SweepResult; longRunning: SweepResult } | null;
};

export function createHandler(getDeps: () => ReconcilerDeps) {
  // Each run is a trace of its own; what it fixes is linked from the traces of the executions.
  return () =>
    tracer.startActiveSpan("reconcile", async (span) => {
      try {
        return await reconcile(getDeps());
      } catch (e) {
        span.recordException(e as Error);
        span.setStatus({
          code: SpanStatusCode.ERROR,
          message: e instanceof Error ? e.message : String(e),
        });
        throw e;
      } finally {
        span.end();
      }
    });
}

async function reconcile(deps: ReconcilerDeps): Promise<ReconcilerResult> {
  const schedules = await syncFromDatabase(deps.config);
  console.log(JSON.stringify({ message: "reconciled schedules", ...schedules }));
  const executions = await reconcileExecutions(deps.executions);
  console.log(JSON.stringify({ message: "reconciled executions", ...executions }));
  // After the executions, so that runs see the node executions finished above.
  const pipelineRuns = await reconcilePipelineRuns(deps.executions);
  console.log(JSON.stringify({ message: "reconciled pipeline runs", ...pipelineRuns }));
  // What finished above (or without an event reaching the orchestrator), and long runs.
  const notifications = deps.notifications
    ? {
        finished: await queueFinishedNotifications(deps.notifications),
        longRunning: await queueLongRunningNotifications(deps.notifications),
      }
    : null;
  console.log(JSON.stringify({ message: "queued notifications", notifications }));
  // Failing the invocation makes the Lambda error metric (and its alarm) reflect it.
  const problems = [
    ...(schedules.failed.length > 0
      ? [
          `failed to sync ${schedules.failed.length} schedule(s): ${JSON.stringify(schedules.failed)}`,
        ]
      : []),
    ...(executions.failed.length > 0
      ? [
          `failed to check ${executions.failed.length} execution(s): ${JSON.stringify(executions.failed)}`,
        ]
      : []),
    ...(pipelineRuns.failed.length > 0
      ? [
          `failed to check ${pipelineRuns.failed.length} pipeline run(s): ${JSON.stringify(pipelineRuns.failed)}`,
        ]
      : []),
  ];
  if (problems.length > 0) throw new Error(problems.join("; "));
  return { schedules, executions, pipelineRuns, notifications };
}

let deps: ReconcilerDeps | undefined;
export const handler = withTelemetry(
  "job-jockey-reconciler",
  createHandler(() => {
    if (!deps) {
      const config = configServiceFromEnv();
      deps = {
        config,
        executions: executionServiceFromEnv(process.env, config.db),
        notifications: notificationDepsFromEnv(process.env, config.db),
      };
    }
    return deps;
  }),
);
