import { DsqlSigner } from "@aws-sdk/dsql-signer";
import { drizzle } from "drizzle-orm/node-postgres";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import pg from "pg";
import * as schema from "./schema.ts";

// In AWS the Lambdas connect to Aurora DSQL with an IAM auth token as the password. Local
// development and tests use a plain PostgreSQL connection (DATABASE_URL), since DSQL has no local
// equivalent.
export type DbConfig =
  | { driver: "dsql"; endpoint: string; region?: string }
  | { driver: "postgres"; url: string };

export type Db = PgDatabase<PgQueryResultHKT, typeof schema>;

export const dbConfigFromEnv = (env: NodeJS.ProcessEnv = process.env): DbConfig => {
  if (env.DATABASE_URL) return { driver: "postgres", url: env.DATABASE_URL };
  if (env.DSQL_ENDPOINT) return { driver: "dsql", endpoint: env.DSQL_ENDPOINT };
  throw new Error("DATABASE_URL or DSQL_ENDPOINT must be set");
};

type Sleep = (ms: number) => Promise<void>;
const defaultSleep: Sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const MAX_ATTEMPTS = 8;

// serialization_failure: Aurora DSQL's optimistic concurrency control rejects the later of two
// conflicting transactions at commit (OC000), or a statement planned against a schema that changed
// since (OC001). Locally PostgreSQL makes them wait for row locks instead (read committed);
// deadlock_detected can only happen there.
//
// Both make SELECT ... FOR UPDATE serialize transactions on a row: PostgreSQL by blocking the later
// one, whose following statements then see what the first committed; DSQL by treating it as a
// write, so that the later one fails at commit and is run again from the start (withConflictRetry).
// PostgreSQL's repeatable read would do neither (it only fails on rows that were changed), so it is
// not used locally even though DSQL is fixed at it.
const RETRYABLE_CODES = new Set(["40001", "40P01"]);

const isRetryable = (e: unknown): boolean => {
  for (let err = e; err instanceof Error; err = err.cause) {
    if (RETRYABLE_CODES.has((err as { code?: string }).code ?? "")) return true;
  }
  return false;
};

// Runs `run` again while it fails on a conflict, with jittered exponential backoff. `run` must be
// a whole transaction (or a single statement outside one), so that nothing of a failed try remains.
export async function retryOnConflict<T>(
  run: () => Promise<T>,
  sleep: Sleep = defaultSleep,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run();
    } catch (e) {
      if (!isRetryable(e) || attempt >= MAX_ATTEMPTS) throw e;
      await sleep(Math.random() * Math.min(1_000, 10 * 2 ** attempt));
    }
  }
}

// DSQL closes connections after an hour; they are replaced before that.
const MAX_LIFETIME_SECONDS = 50 * 60;

export const createPool = (config: DbConfig, sleep?: Sleep): pg.Pool => {
  const pool =
    config.driver === "postgres" ? new pg.Pool({ connectionString: config.url }) : dsqlPool(config);
  // An idle connection that the server closes (restart, failover) emits "error" on the pool; without
  // a listener that crashes the process. The next query opens a new connection.
  pool.on("error", (e) => console.error(`idle database connection failed: ${e.message}`));
  // Statements outside a transaction (Pool.query) commit on their own, so they can be retried. Those
  // in a transaction go through a client of the pool, and the transaction is retried (createDb).
  const query = pool.query.bind(pool) as (...args: unknown[]) => Promise<unknown>;
  pool.query = ((...args: unknown[]) =>
    retryOnConflict(() => query(...args), sleep)) as typeof pool.query;
  return pool;
};

// DsqlSigner does not fall back to the region of the environment (it signs for "undefined"), so
// the region defaults to the one in the endpoint (<cluster id>.dsql.<region>.on.aws).
const dsqlPool = ({ endpoint, region }: { endpoint: string; region?: string }) => {
  const signer = new DsqlSigner({ hostname: endpoint, region: region ?? endpoint.split(".")[2] });
  return new pg.Pool({
    host: endpoint,
    port: 5432,
    database: "postgres",
    user: "admin",
    // A token is valid for 15 minutes, and is only needed while connecting.
    password: () => signer.getDbConnectAdminAuthToken(),
    ssl: true,
    maxLifetimeSeconds: MAX_LIFETIME_SECONDS,
  });
};

// Transactions are retried whole on conflicts, so their callbacks must only touch the database
// (anything else goes after the transaction).
export const withConflictRetry = <D extends Db>(db: D, sleep?: Sleep): D => {
  const transaction = db.transaction.bind(db);
  db.transaction = ((...args: Parameters<Db["transaction"]>) =>
    retryOnConflict(() => transaction(...args), sleep)) as D["transaction"];
  return db;
};

export const createDb = (config: DbConfig, sleep?: Sleep): Db =>
  withConflictRetry(drizzle(createPool(config, sleep), { schema }), sleep);
