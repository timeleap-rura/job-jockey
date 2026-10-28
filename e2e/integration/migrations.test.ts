// Applies the migrations exactly as bundled into the migrate Lambda, through the same
// runMigrations() it calls, to a real PostgreSQL of the version Aurora DSQL is compatible with.
// Aurora DSQL has no local equivalent; here the statements are applied as they are, where DSQL gets
// them in its own form (toDsql in db/migrate.ts, checked by the unit tests), one at a time either way.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createDb, MIGRATIONS_TABLE, runMigrations, schema } from "@job-jockey/core/db";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { eq, sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bundles } from "../support/paths.ts";

const migrationsFolder = join(bundles.migrate, "migrations");

let container: StartedPostgreSqlContainer;
let pool: pg.Pool;

beforeAll(async () => {
  container = await new PostgreSqlContainer("postgres:16-alpine").start();
  pool = new pg.Pool({ connectionString: container.getConnectionUri() });
});

afterAll(async () => {
  await pool?.end();
  await container?.stop();
});

const query = async <T extends pg.QueryResultRow>(sql: string, params: unknown[] = []) =>
  (await pool.query<T>(sql, params)).rows;

const expectViolation = async (sql: string, params: unknown[], code: string) => {
  await expect(pool.query(sql, params)).rejects.toMatchObject({ code });
};

describe("database migrations", () => {
  it("apply cleanly to an empty database", async () => {
    await runMigrations(
      { driver: "postgres", url: container.getConnectionUri() },
      migrationsFolder,
    );
    const tables = await query<{ table_name: string }>(
      "select table_name from information_schema.tables where table_schema = 'public' order by 1",
    );
    expect(tables.map((t) => t.table_name)).toEqual([
      "audit_logs",
      "config_revisions",
      "executions",
      "idempotency_keys",
      MIGRATIONS_TABLE,
      "jobs",
      "locks",
      "notification_destinations",
      "pipeline_run_nodes",
      "pipeline_runs",
      "pipelines",
      "schedules",
    ]);
  });

  it("are idempotent", async () => {
    await runMigrations(
      { driver: "postgres", url: container.getConnectionUri() },
      migrationsFolder,
    );
    const [{ count }] = (await query<{ count: string }>(
      `select count(*) from ${MIGRATIONS_TABLE} where finished_at is not null`,
    )) as [{ count: string }];
    const journal = JSON.parse(
      readFileSync(join(migrationsFolder, "meta/_journal.json"), "utf8"),
    ) as { entries: unknown[] };
    expect(Number(count)).toBe(journal.entries.length);
  });

  const insertJob = (name: string, deletedAt: Date | null = null) =>
    query<{ id: string }>(
      `insert into jobs (name, owner_team, runner, target, timeout_sec, concurrency, deleted_at)
       values ($1, 'team', 'lambda', '{}', 60, '{}', $2) returning id`,
      [name, deletedAt],
    );

  it("allow reusing the name of a soft-deleted job but not of an active one", async () => {
    await insertJob("daily-report", new Date());
    await insertJob("daily-report");
    await expectViolation(
      `insert into jobs (name, owner_team, runner, target, timeout_sec, concurrency)
       values ('daily-report', 'team', 'lambda', '{}', 60, '{}')`,
      [],
      "23505", // unique_violation
    );
  });

  it("reject unknown enum values", async () => {
    await expectViolation(
      `insert into jobs (name, owner_team, runner, target, timeout_sec, concurrency)
       values ('x', 'team', 'k8s', '{}', 60, '{}')`,
      [],
      "23514", // check_violation
    );
  });

  it("keep executions linked to their job and pipeline run", async () => {
    const [job] = (await insertJob("linked")) as [{ id: string }];
    await expectViolation(
      `insert into executions (job_id, trigger, triggered_by, status, pipeline_run_id)
       values ($1, 'manual', 'alice', 'PENDING', gen_random_uuid())`,
      [job.id],
      "23503", // foreign_key_violation
    );
    const [execution] = (await query<{ status: string; created_at: Date }>(
      `insert into executions (job_id, trigger, triggered_by, status)
       values ($1, 'manual', 'alice', 'PENDING') returning status, created_at`,
      [job.id],
    )) as [{ status: string; created_at: Date }];
    expect(execution.status).toBe("PENDING");
    expect(execution.created_at).toBeInstanceOf(Date);
  });

  it("allow re-creating a removed schedule but not duplicating an active one", async () => {
    const [job] = (await insertJob("scheduled")) as [{ id: string }];
    const insert = `insert into schedules (target_type, target_id, name, expression, timezone, scheduler_name, deleted_at)
                    values ('job', $1, 'hourly', 'rate(1 hour)', 'UTC', 'job.scheduled.hourly', $2)`;
    await query(insert, [job.id, new Date()]);
    await query(insert, [job.id, null]);
    await expectViolation(insert, [job.id, null], "23505");
  });

  it("scope idempotency keys per principal", async () => {
    const insert = `insert into idempotency_keys (principal, key, request_hash, response)
                    values ($1, 'k1', 'h', '{}')`;
    await query(insert, ["alice"]);
    await query(insert, ["bob"]);
    await expectViolation(insert, ["alice"], "23505");
  });

  it("retry transactions that conflict, as Aurora DSQL makes them", async () => {
    // Repeatable read (DSQL's only isolation level) fails the later of two transactions that
    // change the same row with a serialization failure, as DSQL does; createDb runs them again.
    const db = createDb({ driver: "postgres", url: container.getConnectionUri() });
    const [job] = (await insertJob("contended")) as [{ id: string }];
    const bump = () =>
      db.transaction(
        async (tx) => {
          const [row] = await tx
            .select({ timeoutSec: schema.jobs.timeoutSec })
            .from(schema.jobs)
            .where(eq(schema.jobs.id, job.id))
            .for("update");
          await tx.execute(sql`select pg_sleep(0.05)`);
          await tx
            .update(schema.jobs)
            .set({ timeoutSec: (row?.timeoutSec ?? 0) + 1 })
            .where(eq(schema.jobs.id, job.id));
        },
        { isolationLevel: "repeatable read" },
      );
    await Promise.all(Array.from({ length: 5 }, bump));
    const [{ timeout_sec }] = (await query<{ timeout_sec: number }>(
      "select timeout_sec from jobs where id = $1",
      [job.id],
    )) as [{ timeout_sec: number }];
    expect(timeout_sec).toBe(60 + 5);
    await (db as unknown as { $client: pg.Pool }).$client.end();
  });
});
