// The local environment of `pnpm dev`, started from scratch in containers: PostgreSQL (migrated)
// and MiniStack with infra/envs/local applied, on one Docker network so that the job-runner Lambdas
// inside MiniStack reach the database. Needs the Lambda bundles (`pnpm build`).
import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { configServiceFromEnv } from "@job-scheduler/core/aws";
import { applyConfig } from "@job-scheduler/core/config";
import { runMigrations } from "@job-scheduler/core/db";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import { Network } from "testcontainers";
import { applyLocalInfra, awsEnv, startMiniStack } from "./ministack.ts";
import { bundles, localConfigDir } from "./paths.ts";

export type LocalEnvironment = {
  // Everything the AWS adapters and the bundles read (AWS_*, JOB_RUNNER_ARN, DATABASE_URL, ...).
  env: Record<string, string>;
  endpoint: string;
  databaseUrl: string;
  stop(): Promise<void>;
};

const DB = { user: "job_scheduler", password: "job_scheduler", name: "job_scheduler" };

export async function startLocalEnvironment(): Promise<LocalEnvironment> {
  const network = await new Network().start();
  const [postgres, ministack] = await Promise.all([
    new PostgreSqlContainer("postgres:16-alpine")
      .withNetwork(network)
      .withNetworkAliases("postgres")
      .withUsername(DB.user)
      .withPassword(DB.password)
      .withDatabase(DB.name)
      .start(),
    startMiniStack(network),
  ]);
  const databaseUrl = postgres.getConnectionUri();
  await runMigrations(
    { driver: "postgres", url: databaseUrl },
    join(bundles.migrate, "migrations"),
  );
  const infra = await applyLocalInfra(
    ministack.endpoint,
    `postgres://${DB.user}:${DB.password}@postgres:5432/${DB.name}`,
  );
  return {
    env: { ...infra, ...awsEnv(ministack.endpoint), ENV_NAME: "local", DATABASE_URL: databaseUrl },
    endpoint: ministack.endpoint,
    databaseUrl,
    async stop() {
      await Promise.all([postgres.stop(), ministack.container.stop()]);
      await network.stop();
    },
  };
}

export async function readConfigFiles(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const e of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (e.isFile() && e.name.endsWith(".yaml")) {
      const path = join(e.parentPath, e.name);
      out[relative(dir, path)] = await readFile(path, "utf8");
    }
  }
  return out;
}

// What `pnpm dev:apply` does: applies the sample config (or `files`) to the environment.
export async function applyLocalConfig(
  env: Record<string, string>,
  files?: Record<string, string>,
) {
  const deps = configServiceFromEnv(env);
  const result = await applyConfig(deps, files ?? (await readConfigFiles(localConfigDir)), {
    gitSha: "e2e",
    actor: "e2e",
  });
  if (!result.ok) throw new Error(`config apply failed: ${JSON.stringify(result.errors)}`);
  return result;
}
