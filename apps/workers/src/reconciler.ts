// Runs periodically and makes EventBridge Scheduler match the database again, repairing syncs that
// failed during config apply and schedules changed by hand (docs/design.md §2).
import { configServiceFromEnv } from "@job-scheduler/core/aws";
import {
  type ConfigServiceDeps,
  type SyncResult,
  syncFromDatabase,
} from "@job-scheduler/core/config";

export function createHandler(getDeps: () => ConfigServiceDeps) {
  return async (): Promise<SyncResult> => {
    const result = await syncFromDatabase(getDeps());
    console.log(JSON.stringify({ message: "reconciled schedules", ...result }));
    // Failing the invocation makes the Lambda error metric (and its alarm) reflect it.
    if (result.failed.length > 0) {
      throw new Error(
        `failed to sync ${result.failed.length} schedule(s): ${JSON.stringify(result.failed)}`,
      );
    }
    return result;
  };
}

let deps: ConfigServiceDeps | undefined;
export const handler = createHandler(() => (deps ??= configServiceFromEnv()));
