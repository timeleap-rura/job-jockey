// Local development backend: mock IdP + API (+ migrations on the docker compose PostgreSQL). The
// API runs jobs on MiniStack (infra/envs/local). Started by `pnpm dev` with `node --watch`, so it
// restarts when API sources change. The Vite dev server proxies /api, /config.json and /__dev to it.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { executionServiceFromEnv, scheduleActivationFromEnv } from "@job-jockey/core/aws";
import { createDb, type Db, dbConfigFromEnv, runMigrations } from "@job-jockey/core/db";
import type { ExecutionServiceDeps } from "@job-jockey/core/executions";
import type { ScheduleActivationDeps } from "@job-jockey/core/schedules";
import { startTelemetry } from "@job-jockey/core/telemetry/sdk";
import { localAwsEnv } from "./aws-env.ts";
import { LOCAL_API_PORT, LOCAL_IDP_PORT, LOCAL_OTLP_ENDPOINT } from "./constants.ts";
import { startMockIdp } from "./idp.ts";
import { createLocalRoutes } from "./routes.ts";

const env = localAwsEnv();
startTelemetry("job-jockey-api", {
  OTEL_EXPORTER_OTLP_ENDPOINT: LOCAL_OTLP_ENDPOINT,
  ...process.env,
});
const databaseUrl = env.DATABASE_URL as string;
const migrationsFolder = join(dirname(fileURLToPath(import.meta.url)), "../../core/migrations");
await runMigrations({ driver: "postgres", url: databaseUrl }, migrationsFolder);

const idp = await startMockIdp({
  port: LOCAL_IDP_PORT,
  stateFile: join(dirname(fileURLToPath(import.meta.url)), "../.state/idp.json"),
});
let db: Db | undefined;
const database = () => (db ??= createDb(dbConfigFromEnv(env)));
let executions: ExecutionServiceDeps | undefined;
let schedules: ScheduleActivationDeps | undefined;
const server = serve({
  fetch: createLocalRoutes(
    idp,
    () => (executions ??= executionServiceFromEnv(env, database())),
    () => (schedules ??= scheduleActivationFromEnv(env, database())),
  ).fetch,
  port: LOCAL_API_PORT,
  hostname: "localhost",
});

console.log(`API      http://localhost:${LOCAL_API_PORT}/api/v1 (via the console: /api/v1)`);
console.log(`IdP      ${idp.issuer} (signs everyone in as ${idp.currentUser().username})`);
console.log(`Database ${databaseUrl.replace(/:[^:@/]+@/, ":***@")}`);
console.log(`AWS      ${env.AWS_ENDPOINT_URL} (MiniStack, job runner ${env.JOB_RUNNER_ARN})`);
console.log("Traces   http://localhost:16686 (Jaeger)");

const shutdown = async () => {
  server.close();
  await idp.stop();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
