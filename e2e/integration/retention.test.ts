// The retention bundle against PostgreSQL and MiniStack with infra/envs/local applied: old rows are
// written to the archive bucket (through the real S3 adapter) and then deleted. It is invoked the way
// job-runner invokes it, since it runs as a job of job-jockey itself (docs/design.md §2.8).
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import { GetObjectCommand, ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";
import { runMigrations } from "@job-jockey/core/db";
import type { JobPayload } from "@job-jockey/core/executions";
import type { RetentionResult } from "@job-jockey/core/retention";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import pg from "pg";
import type { StartedTestContainer } from "testcontainers";
import { afterAll, beforeAll, expect, it } from "vitest";
import { applyLocalInfra, awsEnv, clientConfig, startMiniStack } from "../support/ministack.ts";
import { bundles } from "../support/paths.ts";

type Handler = (
  event: unknown,
  context: { getRemainingTimeInMillis(): number },
) => Promise<RetentionResult>;

let postgres: StartedPostgreSqlContainer;
let ministack: StartedTestContainer;
let pool: pg.Pool;
let s3: S3Client;
let bucket: string;

beforeAll(async () => {
  let endpoint: string;
  [postgres, { container: ministack, endpoint }] = await Promise.all([
    new PostgreSqlContainer("postgres:16-alpine").start(),
    startMiniStack(),
  ]);
  await runMigrations(
    { driver: "postgres", url: postgres.getConnectionUri() },
    join(bundles.migrate, "migrations"),
  );
  pool = new pg.Pool({ connectionString: postgres.getConnectionUri() });
  const infra = await applyLocalInfra(endpoint);
  bucket = infra.ARCHIVE_BUCKET as string;
  const env = { ...infra, ...awsEnv(endpoint), DATABASE_URL: postgres.getConnectionUri() };
  // The bundle reads its settings from process.env, like on Lambda.
  Object.assign(process.env, env);
  s3 = new S3Client({ ...clientConfig(endpoint), forcePathStyle: true });
});

afterAll(async () => {
  await pool?.end();
  await Promise.all([postgres?.stop(), ministack?.stop()]);
});

const one = async (text: string, values: unknown[] = []) =>
  ((await pool.query(text, values)).rows[0] as { id: string }).id;

const archivedRows = async (prefix: string) => {
  const listed = await s3.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix }));
  const rows: Record<string, unknown>[] = [];
  for (const { Key } of listed.Contents ?? []) {
    const object = await s3.send(new GetObjectCommand({ Bucket: bucket, Key }));
    const text = gunzipSync(
      await (object.Body as { transformToByteArray(): Promise<Uint8Array> }).transformToByteArray(),
    ).toString();
    rows.push(
      ...text
        .trimEnd()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, unknown>),
    );
  }
  return rows;
};

it("archives old executions and pipeline runs to S3 and deletes them with old idempotency keys", async () => {
  const jobId = await one(
    `insert into jobs (name, owner_team, runner, target, timeout_sec, concurrency)
     values ('a', 'platform', 'lambda', '{}', 60, '{"policy":"allow","max":1}') returning id`,
  );
  const pipelineId = await one(
    `insert into pipelines (name, owner_team, nodes, concurrency, timeout_sec)
     values ('p', 'platform', '[]', '{"policy":"allow","max":1}', 60) returning id`,
  );
  const execution = (finishedAt: string, runId: string | null = null) =>
    one(
      `insert into executions (job_id, trigger, triggered_by, status, pipeline_run_id, node_id, created_at, finished_at)
       values ($1, 'manual', 'user:alice', 'SUCCEEDED', $2, $3, $4, $4) returning id`,
      [jobId, runId, runId && "a", finishedAt],
    );
  const old = "2020-01-01T00:00:00Z";
  const standalone = await execution(old);
  const kept = await execution(new Date().toISOString());
  const runId = await one(
    `insert into pipeline_runs (pipeline_id, trigger, triggered_by, status, pipeline_snapshot, created_at, finished_at)
     values ($1, 'manual', 'user:alice', 'SUCCEEDED', '{}', $2, $2) returning id`,
    [pipelineId, old],
  );
  const nodeExecution = await execution(old, runId);
  await pool.query(
    `insert into pipeline_run_nodes (pipeline_run_id, node_id, status, execution_id)
     values ($1, 'a', 'SUCCEEDED', $2)`,
    [runId, nodeExecution],
  );
  await pool.query(
    `insert into idempotency_keys (principal, key, request_hash, response, created_at)
     values ('user:alice', 'k', 'h', '{}', $1)`,
    [old],
  );

  const { handler } = (await import(pathToFileURL(join(bundles.retention, "index.mjs")).href)) as {
    handler: Handler;
  };
  const event: JobPayload = {
    input: {},
    context: {
      executionId: "0199a000-0000-7000-8000-000000000000",
      jobName: "job-jockey-retention",
      trigger: "scheduled",
      scheduledAt: new Date().toISOString(),
      attempt: 1,
      pipelineRunId: null,
      nodeId: null,
      traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",
    },
  };
  const result = await handler(event, { getRemainingTimeInMillis: () => 900_000 });
  // job-runner records what the function returns as the execution's output.
  expect(JSON.parse(JSON.stringify(result))).toEqual({
    idempotencyKeys: 1,
    pipelineRuns: 1,
    executions: 2,
    objects: 4,
    done: true,
  });

  expect((await pool.query("select id from executions")).rows).toEqual([{ id: kept }]);
  expect((await pool.query("select * from pipeline_runs")).rows).toEqual([]);
  expect((await pool.query("select * from idempotency_keys")).rows).toEqual([]);
  expect((await archivedRows("executions/")).map((r) => r.id).sort()).toEqual(
    [standalone, nodeExecution].sort(),
  );
  expect(await archivedRows("pipeline_runs/")).toEqual([
    expect.objectContaining({
      id: runId,
      status: "SUCCEEDED",
      finishedAt: "2020-01-01T00:00:00.000Z",
    }),
  ]);
  expect(await archivedRows("pipeline_run_nodes/")).toEqual([
    expect.objectContaining({ pipelineRunId: runId, executionId: nodeExecution }),
  ]);
});
