// Applies the migrations exactly as bundled into the migrate Lambda, through the same
// runMigrations() it calls, to a real PostgreSQL with the same major version as the Aurora cluster.
// In AWS the driver is the RDS Data API, which has no local equivalent; locally (and here) it is
// node-postgres, but the SQL and the journal are the same files.
import { readFileSync } from "node:fs";
import { cp, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runMigrations } from "@job-scheduler/core/db";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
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
      "jobs",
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
      "select count(*) from drizzle.__drizzle_migrations",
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
      "22P02", // invalid_text_representation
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

  it("do not notify runs that finished before notifications existed", async () => {
    // A database migrated up to just before notifications, with a finished execution in it.
    await query("create database before_notifications");
    const url = container.getConnectionUri().replace(/\/[^/]+$/, "/before_notifications");
    const partial = await mkdtemp(join(tmpdir(), "migrations-"));
    await cp(migrationsFolder, partial, { recursive: true });
    const journalPath = join(partial, "meta/_journal.json");
    const journal = JSON.parse(await readFile(journalPath, "utf8")) as {
      entries: { tag: string }[];
    };
    const index = journal.entries.findIndex((e) => e.tag.endsWith("_notifications"));
    expect(index).toBeGreaterThan(0);
    await writeFile(
      journalPath,
      JSON.stringify({ ...journal, entries: journal.entries.slice(0, index) }),
    );
    await runMigrations({ driver: "postgres", url }, partial);
    const before = new pg.Pool({ connectionString: url });
    try {
      const [job] = (
        await before.query(
          `insert into jobs (name, owner_team, runner, target, timeout_sec, concurrency)
           values ('old', 't', 'lambda', '{}', 60, '{}') returning id`,
        )
      ).rows as [{ id: string }];
      await before.query(
        `insert into executions (job_id, trigger, triggered_by, status, finished_at)
         values ($1, 'manual', 'alice', 'FAILED', now()), ($1, 'manual', 'alice', 'RUNNING', null)`,
        [job.id],
      );
      await runMigrations({ driver: "postgres", url }, migrationsFolder);
      const rows = (
        await before.query("select status, notified_at from executions order by status::text")
      ).rows as { status: string; notified_at: Date | null }[];
      expect(rows.map((r) => [r.status, r.notified_at instanceof Date])).toEqual([
        ["FAILED", true],
        ["RUNNING", false],
      ]);
    } finally {
      await before.end();
    }
  });

  it("scope idempotency keys per principal", async () => {
    const insert = `insert into idempotency_keys (principal, key, request_hash, response)
                    values ($1, 'k1', 'h', '{}')`;
    await query(insert, ["alice"]);
    await query(insert, ["bob"]);
    await expectViolation(insert, ["alice"], "23505");
  });
});
