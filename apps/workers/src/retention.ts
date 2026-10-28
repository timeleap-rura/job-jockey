// Runs daily and removes what the database stops keeping (docs/design.md §2.8): Idempotency-Keys
// past their use, and executions and pipeline runs that finished long ago, archived to S3 first.
import { retentionDepsFromEnv, retentionSettingsFromEnv } from "@job-jockey/core/aws";
import {
  applyRetention,
  type RetentionDeps,
  type RetentionSettings,
} from "@job-jockey/core/retention";
import { tracer } from "@job-jockey/core/telemetry";
import { withTelemetry } from "@job-jockey/core/telemetry/sdk";
import { SpanStatusCode } from "@opentelemetry/api";
import type { Context } from "aws-lambda";

// Time left for the last batch (and telemetry) when it stops starting new ones. What is left is
// archived by the next run.
const STOP_BEFORE_TIMEOUT_MS = 60_000;

export function createHandler(
  getDeps: () => RetentionDeps,
  settings: RetentionSettings,
  now: () => Date = () => new Date(),
) {
  return (_event: unknown, context?: Pick<Context, "getRemainingTimeInMillis">) =>
    tracer.startActiveSpan("retention", async (span) => {
      try {
        const result = await applyRetention(getDeps(), {
          now: now(),
          ...settings,
          shouldStop: () =>
            !!context && context.getRemainingTimeInMillis() < STOP_BEFORE_TIMEOUT_MS,
        });
        console.log(JSON.stringify({ message: "applied retention", ...settings, ...result }));
        return result;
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

let deps: RetentionDeps | undefined;
export const handler = withTelemetry(
  "job-jockey-retention",
  createHandler(() => (deps ??= retentionDepsFromEnv()), retentionSettingsFromEnv()),
);
