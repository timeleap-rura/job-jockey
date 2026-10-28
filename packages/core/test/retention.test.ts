import { gunzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { Db } from "../src/db/client.ts";
import {
  executions,
  idempotencyKeys,
  type jobs,
  pipelineRunNodes,
  pipelineRuns,
  type pipelines,
} from "../src/db/schema.ts";
import { MemoryArchiveStore } from "../src/ports/memory.ts";
import {
  applyRetention,
  archiveExecutions,
  archiveKey,
  purgeIdempotencyKeys,
  wasArchived,
} from "../src/retention/index.ts";
import { createTestDb } from "../src/testing/db.ts";
import { insertExecution, insertJob } from "./support/executions.ts";
import { insertPipeline, node } from "./support/pipelines.ts";

let db: Db;
let close: () => Promise<void>;
let archive: MemoryArchiveStore;
let job: typeof jobs.$inferSelect;
let pipeline: typeof pipelines.$inferSelect;

const now = new Date("2026-10-28T00:00:00Z");
const cutoff = new Date("2026-05-01T00:00:00Z");
const old = new Date("2026-04-01T00:00:00Z");
const recent = new Date("2026-10-01T00:00:00Z");

beforeEach(async () => {
  ({ db, close } = await createTestDb());
  archive = new MemoryArchiveStore();
  job = await insertJob(db, "a");
  pipeline = await insertPipeline(db, "p", [node("a")]);
});
afterEach(async () => {
  await close();
});

const finished = (at: Date | null, status: "SUCCEEDED" | "RUNNING" = "SUCCEEDED") => ({
  status,
  createdAt: at ?? old,
  startedAt: at ?? old,
  finishedAt: status === "RUNNING" ? null : at,
});

async function insertRun(
  finishedAt: Date | null,
  { retryOf = null, reuse }: { retryOf?: string | null; reuse?: string } = {},
) {
  const [run] = await db
    .insert(pipelineRuns)
    .values({
      pipelineId: pipeline.id,
      trigger: "manual",
      triggeredBy: "user:alice",
      pipelineSnapshot: { nodes: [node("a")] },
      retryOf,
      ...finished(finishedAt, finishedAt ? "SUCCEEDED" : "RUNNING"),
    })
    .returning();
  const runId = (run as typeof pipelineRuns.$inferSelect).id;
  // A retry reuses the node execution that succeeded in the run it retries.
  const executionId =
    reuse ??
    (
      await insertExecution(db, job.id, {
        trigger: "pipeline",
        pipelineRunId: runId,
        nodeId: "a",
        ...finished(finishedAt, finishedAt ? "SUCCEEDED" : "RUNNING"),
      })
    ).id;
  await db
    .insert(pipelineRunNodes)
    .values({ pipelineRunId: runId, nodeId: "a", status: "SUCCEEDED", executionId });
  return { runId, executionId };
}

const ids = async <T extends { id: string }>(rows: Promise<T[]>) =>
  (await rows).map((r) => r.id).sort();

const archived = (table: string) =>
  [...archive.objects]
    .filter(([key]) => key.startsWith(`${table}/`))
    .flatMap(([, body]) =>
      gunzipSync(body)
        .toString()
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>),
    );

describe("purgeIdempotencyKeys", () => {
  test("deletes the keys created before the cutoff, pending or not", async () => {
    await db.insert(idempotencyKeys).values([
      { principal: "u", key: "old", requestHash: "h", response: { id: "e" }, createdAt: old },
      {
        principal: "u",
        key: "stuck",
        requestHash: "h",
        response: { pending: true },
        createdAt: old,
      },
      { principal: "u", key: "new", requestHash: "h", response: { id: "e" }, createdAt: recent },
    ]);
    expect(await purgeIdempotencyKeys(db, cutoff)).toBe(2);
    expect((await db.select().from(idempotencyKeys)).map((k) => k.key)).toEqual(["new"]);
  });

  test("deletes in batches that fit in an Aurora DSQL transaction", async () => {
    await db.insert(idempotencyKeys).values(
      Array.from({ length: 2_500 }, (_, i) => ({
        principal: "u",
        key: `k${i}`,
        requestHash: "h",
        response: {},
        createdAt: old,
      })),
    );
    expect(await purgeIdempotencyKeys(db, cutoff)).toBe(2_500);
    expect(await db.select().from(idempotencyKeys)).toEqual([]);
  });
});

// A finished run with `width` nodes, each with its own execution.
async function insertWideRun(width: number) {
  const [run] = await db
    .insert(pipelineRuns)
    .values({
      pipelineId: pipeline.id,
      trigger: "manual",
      triggeredBy: "user:alice",
      pipelineSnapshot: { nodes: [] },
      ...finished(old),
    })
    .returning({ id: pipelineRuns.id });
  const runId = (run as { id: string }).id;
  const nodeIds = Array.from({ length: width }, (_, i) => `n${i}`);
  const rows = await db
    .insert(executions)
    .values(
      nodeIds.map((nodeId) => ({
        jobId: job.id,
        trigger: "pipeline" as const,
        triggeredBy: "pipeline",
        pipelineRunId: runId,
        nodeId,
        ...finished(old),
      })),
    )
    .returning({ id: executions.id, nodeId: executions.nodeId });
  await db.insert(pipelineRunNodes).values(
    rows.map((r) => ({
      pipelineRunId: runId,
      nodeId: r.nodeId as string,
      status: "SUCCEEDED" as const,
      executionId: r.id,
    })),
  );
  return runId;
}

describe("archiveExecutions", () => {
  test("archives and deletes standalone executions that finished before the cutoff", async () => {
    const gone = await insertExecution(db, job.id, { ...finished(old), output: { rows: 3 } });
    const kept = await insertExecution(db, job.id, finished(recent));
    const running = await insertExecution(db, job.id, finished(old, "RUNNING"));

    expect(await archiveExecutions({ db, archive }, cutoff)).toEqual({
      pipelineRuns: 0,
      executions: 1,
      objects: 1,
      done: true,
    });
    expect(await ids(db.select().from(executions))).toEqual([kept.id, running.id].sort());
    expect([...archive.objects.keys()]).toEqual([`executions/2026/04/01/${gone.id}.jsonl.gz`]);
    expect(archived("executions")).toEqual([
      expect.objectContaining({
        id: gone.id,
        status: "SUCCEEDED",
        output: { rows: 3 },
        finishedAt: old.toISOString(),
      }),
    ]);
  });

  test("archives a pipeline run with the runs retried from it, once all of them finished", async () => {
    const first = await insertRun(old);
    const retry = await insertRun(old, { retryOf: first.runId, reuse: first.executionId });
    const stillRetried = await insertRun(old);
    const recentRetry = await insertRun(recent, { retryOf: stillRetried.runId });
    const unfinished = await insertRun(null);

    expect(await archiveExecutions({ db, archive }, cutoff)).toEqual({
      pipelineRuns: 2,
      executions: 1,
      objects: 3,
      done: true,
    });
    expect(await ids(db.select().from(pipelineRuns))).toEqual(
      [stillRetried.runId, recentRetry.runId, unfinished.runId].sort(),
    );
    expect(archived("pipeline_runs").map((r) => r.id)).toEqual([first.runId, retry.runId].sort());
    // Run ids are UUIDv7, so the retry sorts after the run it retried.
    expect(archived("pipeline_run_nodes")).toEqual([
      expect.objectContaining({ pipelineRunId: first.runId, executionId: first.executionId }),
      expect.objectContaining({ pipelineRunId: retry.runId, executionId: first.executionId }),
    ]);
    expect(archived("executions").map((r) => r.id)).toEqual([first.executionId]);
    expect(await db.select().from(pipelineRunNodes)).toHaveLength(3);
  });

  test("keeps a run whose node execution has not finished", async () => {
    const { runId, executionId } = await insertRun(old);
    await db.update(executions).set({ status: "RUNNING", finishedAt: null });
    expect((await archiveExecutions({ db, archive }, cutoff)).pipelineRuns).toBe(0);
    expect(await ids(db.select().from(pipelineRuns))).toEqual([runId]);
    expect(await ids(db.select().from(executions))).toEqual([executionId]);
  });

  test("deletes nothing when the archive cannot be written", async () => {
    await insertExecution(db, job.id, finished(old));
    await insertRun(old);
    archive.failNextPut = new Error("denied");
    await expect(archiveExecutions({ db, archive }, cutoff)).rejects.toThrow("denied");
    expect(await db.select().from(pipelineRuns)).toHaveLength(1);
    expect(await db.select().from(executions)).toHaveLength(2);
  });

  test("deletes fewer families at a time when theirs are more rows than a transaction allows", async () => {
    // 2,001 rows each, so not both in one transaction (3,000 rows on Aurora DSQL).
    await insertWideRun(1_000);
    await insertWideRun(1_000);
    expect(await archiveExecutions({ db, archive }, cutoff)).toEqual({
      pipelineRuns: 2,
      executions: 2_000,
      objects: 6,
      done: true,
    });
    expect(await db.select().from(executions)).toEqual([]);
  });

  test("fails on a family too big for one transaction, deleting none of it", async () => {
    const runId = await insertWideRun(1_500);
    await expect(archiveExecutions({ db, archive }, cutoff)).rejects.toThrow(
      `the pipeline runs retried from or as ${runId} have 3001 rows, more than one transaction can delete (3000)`,
    );
    expect(await db.select().from(pipelineRunNodes)).toHaveLength(1_500);
  });

  test("stops between batches when asked to, leaving the rest for the next run", async () => {
    await insertExecution(db, job.id, finished(old));
    await insertRun(old);
    let batches = 0;
    expect(await archiveExecutions({ db, archive }, cutoff, () => batches++ > 0)).toEqual({
      pipelineRuns: 1,
      executions: 1,
      objects: 3,
      done: false,
    });
    expect(await db.select().from(executions)).toHaveLength(1);
  });
});

test("applyRetention purges keys and archives executions by their own retention periods", async () => {
  await db.insert(idempotencyKeys).values({
    principal: "u",
    key: "k",
    requestHash: "h",
    response: { id: "e" },
    createdAt: new Date("2026-10-20T00:00:00Z"),
  });
  await insertExecution(db, job.id, finished(new Date("2026-08-01T00:00:00Z")));
  expect(
    await applyRetention(
      { db, archive },
      { now, executionRetentionDays: 180, idempotencyKeyRetentionDays: 7 },
    ),
  ).toEqual({ idempotencyKeys: 1, pipelineRuns: 0, executions: 0, objects: 0, done: true });
});

test("archiveKey dates objects by their first row and names them after it", () => {
  const createdAt = new Date("2026-01-02T23:59:59Z");
  expect(archiveKey("executions", { id: "e1", createdAt })).toBe(
    "executions/2026/01/02/e1.jsonl.gz",
  );
  expect(archiveKey("pipeline_run_nodes", { pipelineRunId: "r1", nodeId: "a", createdAt })).toBe(
    "pipeline_run_nodes/2026/01/02/r1.a.jsonl.gz",
  );
});

test("wasArchived reads the creation time of UUIDv7 ids", () => {
  // 2026-04-01T00:00:00Z and 2026-10-01T00:00:00Z.
  const createdOld = "019d4657-0000-7000-8000-000000000000";
  const createdRecent = "01a0f4c2-c400-7000-8000-000000000000";
  expect(wasArchived(createdOld, now, 180)).toBe(true);
  expect(wasArchived(createdRecent, now, 180)).toBe(false);
  expect(wasArchived(createdOld.toUpperCase(), now, 180)).toBe(true);
  // Only UUIDv7 ids carry a time.
  expect(wasArchived("019d4657-0000-4000-8000-000000000000", now, 180)).toBe(false);
  expect(wasArchived("not-an-id", now, 180)).toBe(false);
});
