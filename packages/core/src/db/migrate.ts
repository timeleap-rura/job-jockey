// Applies the migrations that drizzle-kit generates (migrations/, listed in meta/_journal.json).
// Aurora DSQL runs each DDL statement in a transaction of its own and does not allow DDL and DML in
// the same one, so every statement is applied on its own, and how many of a migration were applied
// is recorded after each one: a migration that failed halfway carries on from the failed statement.
// The same runs locally, so that what works there works on DSQL too.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createPool, type DbConfig } from "./client.ts";

export type Dialect = "postgres" | "dsql";

export type Executor = {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;
};

export type Migration = { tag: string; hash: string; statements: string[] };

export const MIGRATIONS_TABLE = "job_jockey_migrations";

export async function readMigrations(folder: string): Promise<Migration[]> {
  const journal = JSON.parse(await readFile(join(folder, "meta/_journal.json"), "utf8")) as {
    entries: { tag: string }[];
  };
  return Promise.all(
    journal.entries.map(async ({ tag }) => {
      const text = await readFile(join(folder, `${tag}.sql`), "utf8");
      return {
        tag,
        hash: createHash("sha256").update(text).digest("hex"),
        statements: text
          .split("--> statement-breakpoint")
          .map((s) => s.trim())
          .filter((s) => s.length > 0),
      };
    }),
  );
}

// What drizzle-kit writes that DSQL does not have. Checked for every migration by the tests, so that
// an incompatible one is found before it reaches a DSQL cluster.
const UNSUPPORTED: [RegExp, string][] = [
  [/\bcreate\s+type\b/i, "enum types (use a text column with a CHECK constraint)"],
  [/\b(serial|bigserial|smallserial)\b/i, "serial columns (use UUIDv7 ids)"],
  [/\buuidv7\s*\(/i, "uuidv7() (ids are made by the application, db/uuid.ts)"],
  [/\bpg_advisory/i, "advisory locks (select a row of the locks table for update)"],
  [/\btruncate\b/i, "TRUNCATE (use DELETE)"],
  [/\bcreate\s+(temporary|temp)\b/i, "temporary tables"],
  [/\bcreate\s+(or\s+replace\s+)?(trigger|function|procedure)\b/i, "triggers and functions"],
  [/\bcreate\s+(unique\s+)?index\s+concurrently\b/i, "CREATE INDEX CONCURRENTLY"],
];

export function checkDsqlCompatible(statement: string): void {
  for (const [pattern, what] of UNSUPPORTED) {
    if (pattern.test(statement))
      throw new Error(`Aurora DSQL does not support ${what}:\n${statement}`);
  }
}

const CREATE_INDEX = /^create\s+(unique\s+)?index\s+(.+?)\s+on\s+(\S+)\s+using\s+btree\s*\(/is;
const ADD_FOREIGN_KEY = /^alter\s+table\s+.+\s+add\s+constraint\s+.+\s+foreign\s+key\s/is;

// The DSQL form of a statement: indexes are always built asynchronously (CREATE INDEX ASYNC, and
// btree is the only method, which it does not name), and constraints added to an existing table
// are not checked against its rows (NOT VALID; the tables are new or the rows already comply).
// An index may have been built by a try that failed before recording it, so it is skipped when it
// exists (IF NOT EXISTS), and `index` names it to check that one.
export function toDsql(statement: string): { sql: string; async: boolean; index?: string } {
  checkDsqlCompatible(statement);
  const sql = statement.replace(/;\s*$/, "");
  const index = CREATE_INDEX.exec(sql);
  if (index) {
    const [, unique = "", name, table] = index as unknown as [string, string, string, string];
    return {
      sql: sql.replace(
        CREATE_INDEX,
        `CREATE ${unique ? "UNIQUE " : ""}INDEX ASYNC IF NOT EXISTS ${name} ON ${table} (`,
      ),
      async: true,
      index: name,
    };
  }
  if (ADD_FOREIGN_KEY.test(sql)) return { sql: `${sql} NOT VALID`, async: false };
  return { sql, async: false };
}

type Applied = { hash: string; statements: number; finished: boolean };

async function loadApplied(db: Executor): Promise<Map<string, Applied>> {
  await db.query(
    `create table if not exists ${MIGRATIONS_TABLE} (
      tag text primary key,
      hash text not null,
      statements integer not null,
      finished_at timestamptz
    )`,
  );
  const { rows } = await db.query(
    `select tag, hash, statements, finished_at from ${MIGRATIONS_TABLE}`,
  );
  return new Map(
    rows.map((r) => [
      r.tag as string,
      {
        hash: r.hash as string,
        statements: Number(r.statements),
        finished: r.finished_at !== null,
      },
    ]),
  );
}

// A database whose tables were made by the migrations from before DSQL (drizzle's migrator, enum
// types). They cannot be brought forward; the database has to be made again.
async function refuseOldSchema(db: Executor) {
  const { rows } = await db.query(
    "select 1 from information_schema.tables where table_schema = 'public' and table_name = 'jobs'",
  );
  if (rows.length > 0) {
    throw new Error(
      "the database has tables but no migration records; it was made by the migrations from before Aurora DSQL and has to be recreated (locally: docker compose down -v)",
    );
  }
}

async function applyStatement(db: Executor, statement: string, dialect: Dialect) {
  if (dialect === "postgres") {
    await db.query(statement);
    return;
  }
  const { sql, async, index } = toDsql(statement);
  const { rows } = await db.query(sql);
  if (!async) return;
  // Later statements (and the application) expect the index to be there.
  const jobId = rows[0]?.job_id;
  if (jobId === undefined) {
    // It existed: built by an earlier try, or left INVALID by a failed build.
    const { rows: found } = await db.query(
      "select indisvalid as valid from pg_index where indexrelid = to_regclass($1)",
      [index],
    );
    if (found[0]?.valid !== true) {
      throw new Error(`index ${String(index)} exists but is not valid; drop it and migrate again`);
    }
    return;
  }
  // A procedure, which returns its INOUT argument.
  const { rows: waited } = await db.query("call sys.wait_for_job($1::text)", [jobId]);
  if (waited[0]?.succeeded !== true) {
    throw new Error(`index build ${String(jobId)} failed:\n${sql}`);
  }
}

export async function applyMigrations(db: Executor, migrations: Migration[], dialect: Dialect) {
  const applied = await loadApplied(db);
  if (applied.size === 0) await refuseOldSchema(db);
  for (const { tag, hash, statements } of migrations) {
    const done = applied.get(tag);
    if (done && done.hash !== hash) {
      throw new Error(`migration ${tag} was changed after it was applied`);
    }
    if (done?.finished) continue;
    if (!done) {
      await db.query(`insert into ${MIGRATIONS_TABLE} (tag, hash, statements) values ($1, $2, 0)`, [
        tag,
        hash,
      ]);
    }
    for (let i = done?.statements ?? 0; i < statements.length; i++) {
      await applyStatement(db, statements[i] as string, dialect);
      await db.query(`update ${MIGRATIONS_TABLE} set statements = $2 where tag = $1`, [tag, i + 1]);
    }
    await db.query(`update ${MIGRATIONS_TABLE} set finished_at = now() where tag = $1`, [tag]);
  }
}

export const runMigrations = async (config: DbConfig, migrationsFolder: string) => {
  const pool = createPool(config);
  try {
    await applyMigrations(
      { query: (sql, params) => pool.query(sql, params) },
      await readMigrations(migrationsFolder),
      config.driver === "dsql" ? "dsql" : "postgres",
    );
  } finally {
    await pool.end();
  }
};
