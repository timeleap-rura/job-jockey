import { createApp } from "@job-jockey/api/app";
import { retentionSettingsFromEnv } from "@job-jockey/core/aws";
import type { ExecutionServiceDeps } from "@job-jockey/core/executions";
import type { ScheduleActivationDeps } from "@job-jockey/core/schedules";
import { Hono } from "hono";
import { throughCloudFront } from "./cloudfront.ts";
import { LOCAL_TRACE_URL_TEMPLATE, type LocalUser, SPA_CLIENT_ID } from "./constants.ts";
import type { MockIdp } from "./idp.ts";

// Slack messages the notifier posted to the local destination (infra/envs/local points its webhook
// secret at /__dev/slack), newest last.
const MAX_SLACK_MESSAGES = 100;

// What CloudFront and S3 serve in AWS, minus the console's static files: /api/* goes to the API
// app as CloudFront hands it to the function URL (throughCloudFront) and /config.json points the
// console at the mock IdP. /__dev/user switches who signs in, and /__dev/slack stands in for
// Slack's Incoming Webhooks. `executions` and `schedules` connect the API to the local database and
// MiniStack (see localAwsEnv).
export const createLocalRoutes = (
  idp: MockIdp,
  executions: () => ExecutionServiceDeps,
  schedules: () => ScheduleActivationDeps,
) => {
  // As `pnpm dev:retention` archives them.
  const { executionRetentionDays } = retentionSettingsFromEnv();
  const api = createApp({ verifier: idp.verifier, executions, schedules, executionRetentionDays });
  const apiOrigin = throughCloudFront((request) => api.fetch(request));
  const slack: unknown[] = [];
  return new Hono()
    .post("/__dev/slack", async (c) => {
      const message = await c.req.json<{ text?: string }>();
      slack.push(message);
      slack.splice(0, Math.max(0, slack.length - MAX_SLACK_MESSAGES));
      console.log(`Slack    ${message.text ?? JSON.stringify(message)}`);
      return c.text("ok");
    })
    .get("/__dev/slack", (c) => c.json(slack))
    .get("/__dev/user", (c) => c.json(idp.currentUser()))
    .put("/__dev/user", async (c) => {
      await idp.setCurrentUser(await c.req.json<LocalUser>());
      return c.body(null, 204);
    })
    .get("/config.json", (c) =>
      c.json({
        authority: idp.issuer,
        clientId: SPA_CLIENT_ID,
        cognitoDomain: idp.issuer,
        identityProvider: "GoogleWorkspace",
        traceUrlTemplate: LOCAL_TRACE_URL_TEMPLATE,
      }),
    )
    .all("/api/*", (c) => apiOrigin(c.req.raw));
};
