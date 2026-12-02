// The local stack (packages/local-stack) plus the built console, standing in for the deployed
// stack in the browser e2e suite: like CloudFront, it serves apps/web/dist with the same SPA
// rewrite as the CloudFront function. Jobs run on a fresh local environment in containers (see
// environment.ts) with the sample config applied. Run with: node support/stack.ts
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { executionServiceFromEnv, scheduleActivationFromEnv } from "@job-jockey/core/aws";
import { createDb, dbConfigFromEnv } from "@job-jockey/core/db";
import { createLocalRoutes, startMockIdp } from "@job-jockey/local-stack";
import { CONSOLE_PORT, IDP_PORT } from "./constants.ts";
import { applyLocalConfig, startLocalEnvironment } from "./environment.ts";
import { repoRoot } from "./paths.ts";

const webDist = join(repoRoot, "apps/web/dist");
const indexHtml = await readFile(join(webDist, "index.html"), "utf8");

const environment = await startLocalEnvironment();
await applyLocalConfig(environment.env);
const db = createDb(dbConfigFromEnv(environment.env));
const executions = executionServiceFromEnv(environment.env, db);
const schedules = scheduleActivationFromEnv(environment.env, db);

const idp = await startMockIdp({ port: IDP_PORT });
const cloudfront = createLocalRoutes(
  idp,
  () => executions,
  () => schedules,
)
  .use("/*", serveStatic({ root: webDist }))
  .get("*", (c) => (c.req.path.split("/").pop()?.includes(".") ? c.notFound() : c.html(indexHtml)));

serve({ fetch: cloudfront.fetch, port: CONSOLE_PORT, hostname: "localhost" });
console.log(`console on http://localhost:${CONSOLE_PORT}, IdP on ${idp.issuer}`);
