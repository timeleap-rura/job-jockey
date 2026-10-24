import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { dbConfigFromEnv, runMigrations } from "@job-scheduler/core/db";

// Invoked from CI after `terraform apply`; the migrations directory is copied next to the bundle.
const migrationsFolder = join(dirname(fileURLToPath(import.meta.url)), "migrations");

export const handler = async () => {
  await runMigrations(dbConfigFromEnv(), migrationsFolder);
  return { status: "ok" };
};
