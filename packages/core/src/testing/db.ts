// Real PostgreSQL (compiled to WebAssembly) in-process, so repository code runs against real SQL in
// unit tests without Docker. For tests only (@electric-sql/pglite is a dev dependency).
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import type { Db } from "../db/client.ts";
import * as schema from "../db/schema.ts";

const migrationsFolder = join(dirname(fileURLToPath(import.meta.url)), "../../migrations");

export async function createTestDb(): Promise<{ db: Db; close: () => Promise<void> }> {
  const client = new PGlite();
  const db = drizzle({ client, schema });
  await migrate(db, { migrationsFolder });
  return { db: db as unknown as Db, close: () => client.close() };
}
