import { ECSClient } from "@aws-sdk/client-ecs";
import { LambdaClient } from "@aws-sdk/client-lambda";
import { SchedulerClient } from "@aws-sdk/client-scheduler";
import { SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import type { ConfigServiceDeps } from "../../config/service.ts";
import { createDb, dbConfigFromEnv } from "../../db/client.ts";
import { AwsResourceInspector } from "./inspector.ts";
import { AwsScheduleRegistry } from "./scheduler.ts";
import { AwsSecretStore } from "./secrets.ts";

// AWS SDK client settings from `env`. The SDK would read process.env by itself, but `env` may be a
// different object (jobctl --local). AWS_ENDPOINT_URL points every client at an emulator.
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

// Wires the config service to AWS from environment variables (set by Terraform on the Lambdas, and
// by `pnpm dev:apply` for MiniStack).
export function configServiceFromEnv(env: NodeJS.ProcessEnv = process.env): ConfigServiceDeps {
  const required = (name: string) => {
    const value = env[name];
    if (!value) throw new Error(`${name} is not set`);
    return value;
  };
  const region = required("AWS_REGION");
  const config = awsClientConfig(env);
  return {
    db: createDb(dbConfigFromEnv(env)),
    registry: new AwsScheduleRegistry(required("SCHEDULE_GROUP"), new SchedulerClient(config)),
    inspector: new AwsResourceInspector(new LambdaClient(config), new ECSClient(config)),
    secrets: new AwsSecretStore(new SecretsManagerClient(config)),
    env: required("ENV_NAME"),
    accountId: required("AWS_ACCOUNT_ID"),
    region,
    targets: {
      jobRunnerArn: required("JOB_RUNNER_ARN"),
      pipelineStarterArn: required("PIPELINE_STARTER_ARN"),
      roleArn: required("SCHEDULER_ROLE_ARN"),
      deadLetterArn: env.SCHEDULER_DLQ_ARN || null,
    },
  };
}
