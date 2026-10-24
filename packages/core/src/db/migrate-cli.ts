// Applies migrations to the database in DATABASE_URL (local development).
//   pnpm db:migrate
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { dbConfigFromEnv } from "./client.ts";
import { runMigrations } from "./migrate.ts";

const config = dbConfigFromEnv();
if (config.driver !== "postgres")
  throw new Error("db:migrate is for local databases (DATABASE_URL)");
await runMigrations(config, join(dirname(fileURLToPath(import.meta.url)), "../../migrations"));
console.log("migrations applied");
