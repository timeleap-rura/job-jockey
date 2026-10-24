import { drizzle as drizzleDataApi } from "drizzle-orm/aws-data-api/pg";
import { migrate as migrateDataApi } from "drizzle-orm/aws-data-api/pg/migrator";
import { drizzle as drizzlePostgres } from "drizzle-orm/node-postgres";
import { migrate as migratePostgres } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { createRdsDataClient, type DbConfig } from "./client.ts";

export const runMigrations = async (config: DbConfig, migrationsFolder: string) => {
  if (config.driver === "postgres") {
    const pool = new pg.Pool({ connectionString: config.url });
    try {
      await migratePostgres(drizzlePostgres(pool), { migrationsFolder });
    } finally {
      await pool.end();
    }
    return;
  }
  const { resourceArn, secretArn, database } = config;
  const db = drizzleDataApi(createRdsDataClient(), { resourceArn, secretArn, database });
  await migrateDataApi(db, { migrationsFolder });
};
