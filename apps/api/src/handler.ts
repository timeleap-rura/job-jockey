import { executionServiceFromEnv, retentionSettingsFromEnv } from "@job-jockey/core/aws";
import type { ExecutionServiceDeps } from "@job-jockey/core/executions";
import { withTelemetry } from "@job-jockey/core/telemetry/sdk";
import { CognitoJwtVerifier } from "aws-jwt-verify";
import { handle } from "hono/aws-lambda";
import { createApp } from "./app.ts";

const userPoolId = process.env.COGNITO_USER_POOL_ID;
if (!userPoolId) throw new Error("COGNITO_USER_POOL_ID must be set");

// clientId: null accepts access tokens of every app client in the pool (SPA and M2M clients);
// authorization is decided by roles/scopes, not by which client issued the token.
const verifier = CognitoJwtVerifier.create({ userPoolId, tokenUse: "access", clientId: null });

let executions: ExecutionServiceDeps | undefined;
export const handler = withTelemetry(
  "job-jockey-api",
  handle(
    createApp({
      verifier,
      executions: () => (executions ??= executionServiceFromEnv()),
      executionRetentionDays: retentionSettingsFromEnv().executionRetentionDays,
    }),
  ),
);
