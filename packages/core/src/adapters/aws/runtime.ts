import { CloudWatchLogsClient } from "@aws-sdk/client-cloudwatch-logs";
import { ECSClient } from "@aws-sdk/client-ecs";
import { LambdaClient } from "@aws-sdk/client-lambda";
import { S3Client } from "@aws-sdk/client-s3";
import { SchedulerClient } from "@aws-sdk/client-scheduler";
import { SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { SFNClient } from "@aws-sdk/client-sfn";
import { SQSClient } from "@aws-sdk/client-sqs";
import type { ConfigServiceDeps } from "../../config/service.ts";
import type { SchedulerTargets } from "../../config/sync.ts";
import { createDb, type Db, dbConfigFromEnv } from "../../db/client.ts";
import type { ExecutionServiceDeps } from "../../executions/manual.ts";
import type { NotificationDeps } from "../../notifications/index.ts";
import type { RetentionDeps, RetentionSettings } from "../../retention/index.ts";
import type { ScheduleActivationDeps } from "../../schedules/activation.ts";
import { AwsArchiveStore } from "./archive.ts";
import { AwsResourceInspector } from "./inspector.ts";
import { AwsLogStore } from "./logs.ts";
import { AwsEventQueue } from "./queue.ts";
import { AwsScheduleRegistry } from "./scheduler.ts";
import { AwsSecretStore } from "./secrets.ts";
import { AwsWorkflowEngine } from "./workflow.ts";

// AWS SDK client settings from `env`. The SDK would read process.env by itself, but `env` may be a
// different object (jojo --local). AWS_ENDPOINT_URL points every client at an emulator.
export function awsClientConfig(env: NodeJS.ProcessEnv) {
  const {
    AWS_REGION,
    AWS_ENDPOINT_URL,
    AWS_ACCESS_KEY_ID,
    AWS_SECRET_ACCESS_KEY,
    AWS_SESSION_TOKEN,
  } = env;
  return {
    region: AWS_REGION,
    ...(AWS_ENDPOINT_URL ? { endpoint: AWS_ENDPOINT_URL } : {}),
    ...(AWS_ACCESS_KEY_ID && AWS_SECRET_ACCESS_KEY
      ? {
          credentials: {
            accessKeyId: AWS_ACCESS_KEY_ID,
            secretAccessKey: AWS_SECRET_ACCESS_KEY,
            ...(AWS_SESSION_TOKEN ? { sessionToken: AWS_SESSION_TOKEN } : {}),
          },
        }
      : {}),
  };
}

const requiredFrom = (env: NodeJS.ProcessEnv) => (name: string) => {
  const value = env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

// Wires the config service to AWS from environment variables (set by Terraform on the Lambdas, and
// by `pnpm dev:apply` for MiniStack).
export function configServiceFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  db: Db = createDb(dbConfigFromEnv(env)),
): ConfigServiceDeps {
  const required = requiredFrom(env);
  const region = required("AWS_REGION");
  const config = awsClientConfig(env);
  return {
    db,
    registry: new AwsScheduleRegistry(required("SCHEDULE_GROUP"), new SchedulerClient(config)),
    inspector: new AwsResourceInspector(new LambdaClient(config), new ECSClient(config)),
    secrets: new AwsSecretStore(new SecretsManagerClient(config)),
    env: required("ENV_NAME"),
    accountId: required("AWS_ACCOUNT_ID"),
    region,
    targets: schedulerTargetsFromEnv(env),
    systemJobs: { retentionFunctionArn: env.RETENTION_FUNCTION_ARN || null },
  };
}

// What schedules start, and as whom (the environment of the scheduler module, infra/modules/scheduler).
function schedulerTargetsFromEnv(env: NodeJS.ProcessEnv): SchedulerTargets {
  const required = requiredFrom(env);
  return {
    jobRunnerArn: required("JOB_RUNNER_ARN"),
    pipelineStarterArn: required("PIPELINE_STARTER_ARN"),
    roleArn: required("SCHEDULER_ROLE_ARN"),
    deadLetterArn: env.SCHEDULER_DLQ_ARN || null,
  };
}

// Wires schedule activation (the API) to EventBridge Scheduler, where it updates the one schedule.
export function scheduleActivationFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  db: Db = createDb(dbConfigFromEnv(env)),
): ScheduleActivationDeps {
  return {
    db,
    registry: new AwsScheduleRegistry(
      requiredFrom(env)("SCHEDULE_GROUP"),
      new SchedulerClient(awsClientConfig(env)),
    ),
    targets: schedulerTargetsFromEnv(env),
  };
}

// Wires manual runs, stops, logs and execution reconciliation to AWS (the API and the reconciler).
export function executionServiceFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  db: Db = createDb(dbConfigFromEnv(env)),
): ExecutionServiceDeps {
  const config = awsClientConfig(env);
  return {
    db,
    engine: new AwsWorkflowEngine(requiredFrom(env)("JOB_RUNNER_ARN"), new SFNClient(config)),
    logs: new AwsLogStore(new CloudWatchLogsClient(config)),
    inspector: new AwsResourceInspector(new LambdaClient(config), new ECSClient(config)),
  };
}

// The notifier reads webhook URLs from Secrets Manager.
export const secretStoreFromEnv = (env: NodeJS.ProcessEnv = process.env) =>
  new AwsSecretStore(new SecretsManagerClient(awsClientConfig(env)));

// Wires notification producers (the orchestrator and the reconciler) to the notification queue.
// null when NOTIFICATION_QUEUE_URL is not set: notifications are then not sent.
export function notificationDepsFromEnv(env: NodeJS.ProcessEnv, db: Db): NotificationDeps | null {
  if (!env.NOTIFICATION_QUEUE_URL) return null;
  return {
    db,
    queue: new AwsEventQueue(env.NOTIFICATION_QUEUE_URL, new SQSClient(awsClientConfig(env))),
    consoleUrl: requiredFrom(env)("CONSOLE_URL"),
  };
}

// Wires the retention Lambda to the archive bucket (ARCHIVE_BUCKET).
export function retentionDepsFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  db: Db = createDb(dbConfigFromEnv(env)),
): RetentionDeps {
  // Path-style requests, so that MiniStack's endpoint works without bucket subdomains.
  const s3 = new S3Client({ ...awsClientConfig(env), forcePathStyle: !!env.AWS_ENDPOINT_URL });
  return { db, archive: new AwsArchiveStore(requiredFrom(env)("ARCHIVE_BUCKET"), s3) };
}

// How long the database keeps what retention removes, in days.
export function retentionSettingsFromEnv(env: NodeJS.ProcessEnv = process.env): RetentionSettings {
  const days = (name: string, fallback: number) => {
    const value = Number(env[name] ?? fallback);
    if (!Number.isInteger(value) || value < 1) {
      throw new Error(`${name} must be a whole number of days, not ${env[name]}`);
    }
    return value;
  };
  return {
    executionRetentionDays: days("EXECUTION_RETENTION_DAYS", 180),
    idempotencyKeyRetentionDays: days("IDEMPOTENCY_KEY_RETENTION_DAYS", 7),
  };
}
