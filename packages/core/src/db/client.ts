import {
  DatabaseResumingException,
  RDSDataClient,
  type ServiceInputTypes,
  type ServiceOutputTypes,
} from "@aws-sdk/client-rds-data";
import type { InitializeMiddleware } from "@smithy/types";
import { drizzle } from "drizzle-orm/aws-data-api/pg";
import * as schema from "./schema.ts";

export interface DbConfig {
  resourceArn: string;
  secretArn: string;
  database: string;
}

export const dbConfigFromEnv = (env: NodeJS.ProcessEnv = process.env): DbConfig => {
  const resourceArn = env.DB_CLUSTER_ARN;
  const secretArn = env.DB_SECRET_ARN;
  const database = env.DB_NAME;
  if (!resourceArn || !secretArn || !database) {
    throw new Error("DB_CLUSTER_ARN, DB_SECRET_ARN and DB_NAME must be set");
  }
  return { resourceArn, secretArn, database };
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

export const createDb = (config: DbConfig, client: RDSDataClient = createRdsDataClient()) =>
  drizzle(client, { ...config, schema });

export type Db = ReturnType<typeof createDb>;
