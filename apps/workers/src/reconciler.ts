// Runs periodically and repairs what events and API calls may have missed (docs/design.md §2):
// makes EventBridge Scheduler match the database again (syncs that failed during config apply,
// schedules changed by hand), and finishes executions whose final status was never recorded.
import { configServiceFromEnv, executionServiceFromEnv } from "@job-scheduler/core/aws";
import {
  type ConfigServiceDeps,
  type SyncResult,
  syncFromDatabase,
} from "@job-scheduler/core/config";
import {
  type ExecutionServiceDeps,
  type ReconcileExecutionsResult,
  reconcileExecutions,
} from "@job-scheduler/core/executions";

export type ReconcilerDeps = { config: ConfigServiceDeps; executions: ExecutionServiceDeps };
export type ReconcilerResult = { schedules: SyncResult; executions: ReconcileExecutionsResult };

export function createHandler(getDeps: () => ReconcilerDeps) {
  return async (): Promise<ReconcilerResult> => {
    const deps = getDeps();
    const schedules = await syncFromDatabase(deps.config);
    console.log(JSON.stringify({ message: "reconciled schedules", ...schedules }));
    const executions = await reconcileExecutions(deps.executions);
    console.log(JSON.stringify({ message: "reconciled executions", ...executions }));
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
    ];
    if (problems.length > 0) throw new Error(problems.join("; "));
    return { schedules, executions };
  };
}

let deps: ReconcilerDeps | undefined;
export const handler = createHandler(() => {
  if (!deps) {
    const config = configServiceFromEnv();
    deps = { config, executions: executionServiceFromEnv(process.env, config.db) };
  }
  return deps;
});
