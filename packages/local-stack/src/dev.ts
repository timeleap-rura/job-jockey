// Local development backend: mock IdP + API (+ migrations on the docker compose PostgreSQL).
// Started by `pnpm dev` with `node --watch`, so it restarts when API sources change. The Vite dev
// server proxies /api, /config.json and /__dev to it.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { runMigrations } from "@job-scheduler/core/db";
import { LOCAL_API_PORT, LOCAL_DATABASE_URL, LOCAL_IDP_PORT } from "./constants.ts";
import { startMockIdp } from "./idp.ts";
import { createLocalRoutes } from "./routes.ts";

const databaseUrl = process.env.DATABASE_URL ?? LOCAL_DATABASE_URL;
const migrationsFolder = join(dirname(fileURLToPath(import.meta.url)), "../../core/migrations");
await runMigrations({ driver: "postgres", url: databaseUrl }, migrationsFolder);

const idp = await startMockIdp({
  port: LOCAL_IDP_PORT,
  stateFile: join(dirname(fileURLToPath(import.meta.url)), "../.state/idp.json"),
});
const server = serve({
  fetch: createLocalRoutes(idp).fetch,
  port: LOCAL_API_PORT,
  hostname: "localhost",
});

console.log(`API      http://localhost:${LOCAL_API_PORT}/api/v1 (via the console: /api/v1)`);
console.log(`IdP      ${idp.issuer} (signs everyone in as ${idp.currentUser().username})`);
console.log(`Database ${databaseUrl.replace(/:[^:@/]+@/, ":***@")}`);

const shutdown = async () => {
  server.close();
  await idp.stop();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
