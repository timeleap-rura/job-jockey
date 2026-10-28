import { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  applyMigrations,
  checkDsqlCompatible,
  type Executor,
  MIGRATIONS_TABLE,
  type Migration,
  readMigrations,
  toDsql,
} from "../src/db/migrate.ts";
import { migrationsFolder } from "../src/testing/db.ts";

describe("the migrations", () => {
  it("only use what Aurora DSQL supports", async () => {
    const migrations = await readMigrations(migrationsFolder);
    expect(migrations.length).toBeGreaterThan(0);
    for (const { statements } of migrations) {
      for (const statement of statements) expect(() => toDsql(statement)).not.toThrow();
    }
  });
});

describe("toDsql", () => {
  it("builds indexes asynchronously", () => {
    expect(toDsql(`CREATE INDEX "audit_logs_at_idx" ON "audit_logs" USING btree ("at");`)).toEqual({
      sql: `CREATE INDEX ASYNC IF NOT EXISTS "audit_logs_at_idx" ON "audit_logs" ("at")`,
      async: true,
      index: `"audit_logs_at_idx"`,
    });
    expect(
      toDsql(
        `CREATE UNIQUE INDEX "jobs_name_active_uq" ON "jobs" USING btree ("name") WHERE "jobs"."deleted_at" is null;`,
      ),
    ).toEqual({
      sql: `CREATE UNIQUE INDEX ASYNC IF NOT EXISTS "jobs_name_active_uq" ON "jobs" ("name") WHERE "jobs"."deleted_at" is null`,
      async: true,
      index: `"jobs_name_active_uq"`,
    });
  });

  it("adds foreign keys without checking the existing rows", () => {
    const fk = `ALTER TABLE "executions" ADD CONSTRAINT "executions_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE no action ON UPDATE no action;`;
    expect(toDsql(fk)).toEqual({ sql: `${fk.slice(0, -1)} NOT VALID`, async: false });
  });

  it("leaves other statements as they are", () => {
    expect(toDsql(`CREATE TABLE "locks" (\n\t"name" text PRIMARY KEY NOT NULL\n);`)).toEqual({
      sql: `CREATE TABLE "locks" (\n\t"name" text PRIMARY KEY NOT NULL\n)`,
      async: false,
    });
  });
});

describe("checkDsqlCompatible", () => {
  it.each([
    `CREATE TYPE "public"."runner_type" AS ENUM('lambda', 'ecs')`,
    `CREATE TABLE "t" ("id" serial PRIMARY KEY)`,
    `ALTER TABLE "jobs" ALTER COLUMN "id" SET DEFAULT uuidv7()`,
    `select pg_advisory_xact_lock(1)`,
    `TRUNCATE "jobs"`,
    `CREATE INDEX CONCURRENTLY "x" ON "jobs" ("name")`,
  ])("rejects %s", (statement) => {
    expect(() => checkDsqlCompatible(statement)).toThrow(/Aurora DSQL does not support/);
  });
});

const migration = (tag: string, ...statements: string[]): Migration => ({
  tag,
  hash: `hash-${tag}-${statements.join("|")}`,
  statements,
});

describe("applyMigrations", () => {
  let client: PGlite;
  let db: Executor;

  beforeEach(() => {
    client = new PGlite();
    db = { query: (sql, params) => client.query(sql, params) };
  });
  afterEach(async () => {
    await client.close();
  });

  const tables = async () =>
    (
      await client.query<{ table_name: string }>(
        "select table_name from information_schema.tables where table_schema = 'public' order by 1",
      )
    ).rows.map((r) => r.table_name);

  it("applies each migration once", async () => {
    const migrations = [
      migration("0000_a", "create table a (id int)"),
      migration("0001_b", "create table b (id int)", "insert into b values (1)"),
    ];
    await applyMigrations(db, migrations, "postgres");
    await applyMigrations(db, migrations, "postgres");
    expect(await tables()).toEqual(["a", "b", MIGRATIONS_TABLE]);
    expect((await client.query("select * from b")).rows).toEqual([{ id: 1 }]);
    const records = await client.query<{ tag: string; statements: number }>(
      `select tag, statements from ${MIGRATIONS_TABLE} where finished_at is not null order by tag`,
    );
    expect(records.rows).toEqual([
      { tag: "0000_a", statements: 1 },
      { tag: "0001_b", statements: 2 },
    ]);
  });

  it("carries on from the statement that failed", async () => {
    const broken = migration("0000_a", "create table a (id int)", "create table b (id nope)");
    await expect(applyMigrations(db, [broken], "postgres")).rejects.toThrow(/nope/);
    const fixed = { ...broken, statements: ["create table a (id int)", "create table b (id int)"] };
    // The same file, fixed before it was applied completely.
    await applyMigrations(db, [{ ...fixed, hash: broken.hash }], "postgres");
    expect(await tables()).toEqual(["a", "b", MIGRATIONS_TABLE]);
  });

  it("refuses a migration that was changed after it was applied", async () => {
    await applyMigrations(db, [migration("0000_a", "create table a (id int)")], "postgres");
    await expect(
      applyMigrations(db, [migration("0000_a", "create table a (id bigint)")], "postgres"),
    ).rejects.toThrow("migration 0000_a was changed after it was applied");
  });

  it("refuses a database made by the migrations from before Aurora DSQL", async () => {
    await client.query("create table jobs (id int)");
    await expect(
      applyMigrations(db, [migration("0000_a", "create table a (id int)")], "postgres"),
    ).rejects.toThrow(/has to be recreated/);
  });

  it("applies the real migrations", async () => {
    await applyMigrations(db, await readMigrations(migrationsFolder), "postgres");
    expect((await client.query("select name from locks")).rows).toEqual([{ name: "config-apply" }]);
  });
});

describe("applyMigrations on Aurora DSQL", () => {
  // What the cluster is sent, with answers for the index builds.
  // `existing` is the validity of an index that is already there (CREATE ... IF NOT EXISTS then
  // returns no job).
  const fakeDsql = (jobOk = true, existing?: boolean) => {
    const sent: string[] = [];
    const db: Executor = {
      query: async (sql, params) => {
        sent.push(params ? `${sql} ${JSON.stringify(params)}` : sql);
        if (/^CREATE (UNIQUE )?INDEX ASYNC/.test(sql))
          return { rows: existing === undefined ? [{ job_id: "job-1" }] : [] };
        if (sql.startsWith("call sys.wait_for_job")) return { rows: [{ succeeded: jobOk }] };
        if (sql.includes("from pg_index")) return { rows: [{ valid: existing }] };
        return { rows: [] };
      },
    };
    return { db, sent };
  };

  it("waits for each index to be built", async () => {
    const { db, sent } = fakeDsql();
    await applyMigrations(
      db,
      [migration("0000_a", `CREATE INDEX "a_idx" ON "a" USING btree ("id");`)],
      "dsql",
    );
    const index = sent.indexOf(`CREATE INDEX ASYNC IF NOT EXISTS "a_idx" ON "a" ("id")`);
    expect(index).toBeGreaterThan(0);
    expect(sent[index + 1]).toBe(`call sys.wait_for_job($1::text) ["job-1"]`);
  });

  it("carries on past an index built by a try that failed before recording it", async () => {
    const { db, sent } = fakeDsql(true, true);
    await applyMigrations(
      db,
      [migration("0000_a", `CREATE INDEX "a_idx" ON "a" USING btree ("id");`)],
      "dsql",
    );
    expect(sent).toContain(
      `select indisvalid as valid from pg_index where indexrelid = to_regclass($1) ["\\"a_idx\\""]`,
    );
    expect(sent.some((s) => s.startsWith("call sys.wait_for_job"))).toBe(false);
    expect(sent.at(-1)).toMatch(/set finished_at = now\(\)/);
  });

  it("stops at an index left invalid by a failed build", async () => {
    const { db } = fakeDsql(true, false);
    await expect(
      applyMigrations(
        db,
        [migration("0000_a", `CREATE INDEX "a_idx" ON "a" USING btree ("id");`)],
        "dsql",
      ),
    ).rejects.toThrow(/index "a_idx" exists but is not valid/);
  });

  it("fails when an index could not be built", async () => {
    const { db } = fakeDsql(false);
    await expect(
      applyMigrations(
        db,
        [migration("0000_a", `CREATE UNIQUE INDEX "a_uq" ON "a" USING btree ("id");`)],
        "dsql",
      ),
    ).rejects.toThrow(/index build job-1 failed/);
  });
});
