import {
  DatabaseResumingException,
  RDSDataClient,
  type ServiceInputTypes,
  type ServiceOutputTypes,
} from "@aws-sdk/client-rds-data";
import type { InitializeMiddleware } from "@smithy/types";
import { drizzle as drizzleDataApi } from "drizzle-orm/aws-data-api/pg";
import { drizzle as drizzlePostgres } from "drizzle-orm/node-postgres";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import pg from "pg";
import * as schema from "./schema.ts";

// In AWS the Lambdas reach Aurora through the RDS Data API. Local development and tests use a
// plain PostgreSQL connection (DATABASE_URL), since the Data API has no local equivalent.
export type DbConfig =
  | { driver: "data-api"; resourceArn: string; secretArn: string; database: string }
  | { driver: "postgres"; url: string };

export type Db = PgDatabase<PgQueryResultHKT, typeof schema>;

export const dbConfigFromEnv = (env: NodeJS.ProcessEnv = process.env): DbConfig => {
  if (env.DATABASE_URL) return { driver: "postgres", url: env.DATABASE_URL };
  const resourceArn = env.DB_CLUSTER_ARN;
  const secretArn = env.DB_SECRET_ARN;
  const database = env.DB_NAME;
  if (!resourceArn || !secretArn || !database) {
    throw new Error("DATABASE_URL, or DB_CLUSTER_ARN, DB_SECRET_ARN and DB_NAME must be set");
  }
  return { driver: "data-api", resourceArn, secretArn, database };
};

const RESUME_RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 8_000, 8_000];

type Sleep = (ms: number) => Promise<void>;
const defaultSleep: Sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Aurora Serverless v2 with min 0 ACU auto-pauses. The first Data API call after a pause fails
// with DatabaseResumingException while the cluster wakes up, which the SDK does not retry.
export const retryDatabaseResuming =
  (sleep: Sleep = defaultSleep): InitializeMiddleware<ServiceInputTypes, ServiceOutputTypes> =>
  (next) =>
  async (args) => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await next(args);
      } catch (e) {
        const delay = RESUME_RETRY_DELAYS_MS[attempt];
        if (!(e instanceof DatabaseResumingException) || delay === undefined) throw e;
        await sleep(delay);
      }
    }
  };

export const createRdsDataClient = (sleep?: Sleep) => {
  const client = new RDSDataClient({});
  client.middlewareStack.add(retryDatabaseResuming(sleep), {
    step: "initialize",
    name: "retryDatabaseResuming",
  });
  return client;
};

export const createDb = (
  config: DbConfig,
  rdsData: () => RDSDataClient = createRdsDataClient,
): Db => {
  if (config.driver === "postgres") {
    const pool = new pg.Pool({ connectionString: config.url });
    // An idle connection that the server closes (restart, failover) emits "error" on the pool; without
    // a listener that crashes the process. The next query opens a new connection.
    pool.on("error", (e) => console.error(`idle database connection failed: ${e.message}`));
    return drizzlePostgres(pool, { schema });
  }
  const { resourceArn, secretArn, database } = config;
  return drizzleDataApi(rdsData(), { resourceArn, secretArn, database, schema });
};
