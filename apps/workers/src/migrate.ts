import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createDb, dbConfigFromEnv } from "@job-scheduler/core/db";
import { migrate } from "drizzle-orm/aws-data-api/pg/migrator";

// Invoked from CI after `terraform apply`; the migrations directory is copied next to the bundle.
const migrationsFolder = join(dirname(fileURLToPath(import.meta.url)), "migrations");

export const handler = async () => {
  await migrate(createDb(dbConfigFromEnv()), { migrationsFolder });
  return { status: "ok" };
};
