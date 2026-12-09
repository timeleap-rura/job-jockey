import {
  executionServiceFromEnv,
  retentionSettingsFromEnv,
  scheduleActivationFromEnv,
} from "@job-jockey/core/aws";
import { createDb, type Db, dbConfigFromEnv } from "@job-jockey/core/db";
import type { ExecutionServiceDeps } from "@job-jockey/core/executions";
import type { ScheduleActivationDeps } from "@job-jockey/core/schedules";
import { withTelemetry } from "@job-jockey/core/telemetry/sdk";
import { CognitoJwtVerifier } from "aws-jwt-verify";
import { handle } from "hono/aws-lambda";
import { createApp } from "./app.ts";

const userPoolId = process.env.COGNITO_USER_POOL_ID;
if (!userPoolId) throw new Error("COGNITO_USER_POOL_ID must be set");

// clientId: null accepts access tokens of every app client in the pool (SPA and M2M clients);
// authorization is decided by roles/scopes, not by which client issued the token.
const verifier = CognitoJwtVerifier.create({ userPoolId, tokenUse: "access", clientId: null });

// One connection pool for both, made on first use.
let db: Db | undefined;
const database = () => (db ??= createDb(dbConfigFromEnv()));
let executions: ExecutionServiceDeps | undefined;
let schedules: ScheduleActivationDeps | undefined;
export const handler = withTelemetry(
  "job-jockey-api",
  handle(
    createApp({
      verifier,
      executions: () => (executions ??= executionServiceFromEnv(process.env, database())),
      schedules: () => (schedules ??= scheduleActivationFromEnv(process.env, database())),
      executionRetentionDays: retentionSettingsFromEnv().executionRetentionDays,
    }),
  ),
);
