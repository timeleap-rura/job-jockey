import { expect, test } from "vitest";
import {
  AwsArchiveStore,
  AwsEventQueue,
  AwsLogStore,
  AwsResourceInspector,
  AwsScheduleRegistry,
  AwsSecretStore,
  AwsWorkflowEngine,
  awsClientConfig,
  configServiceFromEnv,
  executionServiceFromEnv,
  notificationDepsFromEnv,
  retentionDepsFromEnv,
  retentionSettingsFromEnv,
  scheduleActivationFromEnv,
  secretStoreFromEnv,
} from "../src/adapters/aws/index.ts";

const env = {
  DATABASE_URL: "postgres://u:p@localhost:5432/db",
  SCHEDULE_GROUP: "job-jockey",
  ENV_NAME: "dev",
  AWS_ACCOUNT_ID: "123456789012",
  AWS_REGION: "ap-northeast-1",
  JOB_RUNNER_ARN: "arn:job-runner",
  PIPELINE_STARTER_ARN: "arn:pipeline-starter",
  SCHEDULER_ROLE_ARN: "arn:role",
};

test("wires the config service to AWS from the environment", () => {
  const deps = configServiceFromEnv({
    ...env,
    SCHEDULER_DLQ_ARN: "arn:dlq",
    RETENTION_FUNCTION_ARN: "arn:retention",
  });
  expect(deps.registry).toBeInstanceOf(AwsScheduleRegistry);
  expect(deps.inspector).toBeInstanceOf(AwsResourceInspector);
  expect(deps.secrets).toBeInstanceOf(AwsSecretStore);
  expect(deps).toMatchObject({
    env: "dev",
    accountId: "123456789012",
    region: "ap-northeast-1",
    targets: {
      jobRunnerArn: "arn:job-runner",
      pipelineStarterArn: "arn:pipeline-starter",
      roleArn: "arn:role",
      deadLetterArn: "arn:dlq",
    },
    systemJobs: { retentionFunctionArn: "arn:retention" },
  });
  expect(configServiceFromEnv(env).targets.deadLetterArn).toBeNull();
  expect(configServiceFromEnv(env).systemJobs.retentionFunctionArn).toBeNull();
});

test("wires the execution service to AWS from the environment", () => {
  const deps = executionServiceFromEnv({
    ...env,
    JOB_RUNNER_ARN: "arn:aws:states:ap-northeast-1:123456789012:stateMachine:job-runner",
  });
  expect(deps.engine).toBeInstanceOf(AwsWorkflowEngine);
  expect(deps.engine.executionArnFor("e1")).toBe(
    "arn:aws:states:ap-northeast-1:123456789012:execution:job-runner:e1",
  );
  expect(deps.logs).toBeInstanceOf(AwsLogStore);
  expect(deps.inspector).toBeInstanceOf(AwsResourceInspector);
});

test("wires schedule activation to the scheduler from the environment", () => {
  const deps = scheduleActivationFromEnv({ ...env, SCHEDULER_DLQ_ARN: "arn:dlq" });
  expect(deps.registry).toBeInstanceOf(AwsScheduleRegistry);
  expect(deps.targets).toEqual({
    jobRunnerArn: "arn:job-runner",
    pipelineStarterArn: "arn:pipeline-starter",
    roleArn: "arn:role",
    deadLetterArn: "arn:dlq",
  });
  const { SCHEDULE_GROUP: _, ...withoutGroup } = env;
  expect(() => scheduleActivationFromEnv(withoutGroup)).toThrow("SCHEDULE_GROUP is not set");
});

test("wires retention to the archive bucket", () => {
  expect(retentionDepsFromEnv({ ...env, ARCHIVE_BUCKET: "archive" }).archive).toBeInstanceOf(
    AwsArchiveStore,
  );
  expect(() => retentionDepsFromEnv(env)).toThrow("ARCHIVE_BUCKET is not set");
});

test("reads the retention periods, rejecting ones that are not whole days", () => {
  expect(retentionSettingsFromEnv({})).toEqual({
    executionRetentionDays: 180,
    idempotencyKeyRetentionDays: 7,
  });
  expect(
    retentionSettingsFromEnv({
      EXECUTION_RETENTION_DAYS: "90",
      IDEMPOTENCY_KEY_RETENTION_DAYS: "1",
    }),
  ).toEqual({ executionRetentionDays: 90, idempotencyKeyRetentionDays: 1 });
  expect(() => retentionSettingsFromEnv({ EXECUTION_RETENTION_DAYS: "0" })).toThrow(
    "EXECUTION_RETENTION_DAYS must be a whole number of days, not 0",
  );
  expect(() => retentionSettingsFromEnv({ IDEMPOTENCY_KEY_RETENTION_DAYS: "1.5" })).toThrow(
    "IDEMPOTENCY_KEY_RETENTION_DAYS must be a whole number of days",
  );
});

test("fails fast on missing settings", () => {
  const { JOB_RUNNER_ARN: _, ...missing } = env;
  expect(() => configServiceFromEnv(missing)).toThrow("JOB_RUNNER_ARN is not set");
  expect(() => executionServiceFromEnv(missing)).toThrow("JOB_RUNNER_ARN is not set");
});

test("client settings come from the given environment, not process.env", () => {
  expect(awsClientConfig({ AWS_REGION: "ap-northeast-1" })).toEqual({ region: "ap-northeast-1" });
  expect(
    awsClientConfig({
      AWS_REGION: "ap-northeast-1",
      AWS_ENDPOINT_URL: "http://localhost:45660",
      AWS_ACCESS_KEY_ID: "id",
      AWS_SECRET_ACCESS_KEY: "secret",
    }),
  ).toEqual({
    region: "ap-northeast-1",
    endpoint: "http://localhost:45660",
    credentials: { accessKeyId: "id", secretAccessKey: "secret" },
  });
  expect(
    awsClientConfig({
      AWS_ACCESS_KEY_ID: "id",
      AWS_SECRET_ACCESS_KEY: "secret",
      AWS_SESSION_TOKEN: "token",
    }).credentials,
  ).toEqual({ accessKeyId: "id", secretAccessKey: "secret", sessionToken: "token" });
  // A key id alone is not usable.
  expect(awsClientConfig({ AWS_ACCESS_KEY_ID: "id" })).toEqual({ region: undefined });
});

test("wires notifications to the queue when one is configured", () => {
  const db = {} as never;
  expect(notificationDepsFromEnv(env, db)).toBeNull();
  const deps = notificationDepsFromEnv(
    { ...env, NOTIFICATION_QUEUE_URL: "https://sqs/q", CONSOLE_URL: "https://jobs" },
    db,
  );
  expect(deps?.queue).toBeInstanceOf(AwsEventQueue);
  expect(deps).toMatchObject({ db, consoleUrl: "https://jobs" });
  expect(() => notificationDepsFromEnv({ ...env, NOTIFICATION_QUEUE_URL: "q" }, db)).toThrow(
    "CONSOLE_URL is not set",
  );
  expect(secretStoreFromEnv(env)).toBeInstanceOf(AwsSecretStore);
});
