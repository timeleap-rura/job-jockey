// What the database stops keeping (docs/design.md §2.8): Idempotency-Keys past their use, and
// executions and pipeline runs that finished long ago. Those are written to S3 first, as gzipped
// JSON Lines (one row per line, as Drizzle reads it), and deleted once the objects are written.
import { gzipSync } from "node:zlib";
import { and, asc, count, inArray, isNull, lt, sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { executions, idempotencyKeys, pipelineRunNodes, pipelineRuns } from "../db/schema.ts";
import type { ArchiveStore } from "../ports/index.ts";

export type RetentionDeps = { db: Db; archive: ArchiveStore };

export type RetentionSettings = {
  executionRetentionDays: number;
  idempotencyKeyRetentionDays: number;
};

export type RetentionOptions = RetentionSettings & {
  now: Date;
  // Checked before each batch; true stops archiving (what is left is archived by the next run).
  shouldStop?: () => boolean;
};

export type ArchiveResult = {
  pipelineRuns: number;
  executions: number;
  objects: number;
  // false when stopped by shouldStop with more to archive.
  done: boolean;
};

export type RetentionResult = ArchiveResult & { idempotencyKeys: number };

// Executions (standalone) or pipeline runs (whole retry families) archived and deleted at a time.
const EXECUTION_BATCH = 200;
const FAMILY_BATCH = 20;
// Rows read per query: an execution may carry 64 KiB of output besides its job snapshot and
// attempts.
const FETCH = 10;
// Aurora DSQL modifies at most 3,000 rows in a transaction.
const MAX_TRANSACTION_ROWS = 3_000;
const KEY_DELETE_BATCH = 1_000;

const DAY_MS = 24 * 60 * 60 * 1000;
const daysBefore = (now: Date, days: number) => new Date(now.getTime() - days * DAY_MS);

export async function applyRetention(
  deps: RetentionDeps,
  options: RetentionOptions,
): Promise<RetentionResult> {
  const idempotencyKeys = await purgeIdempotencyKeys(
    deps.db,
    daysBefore(options.now, options.idempotencyKeyRetentionDays),
  );
  const archived = await archiveExecutions(
    deps,
    daysBefore(options.now, options.executionRetentionDays),
    options.shouldStop,
  );
  return { idempotencyKeys, ...archived };
}

// Whether an execution or pipeline run that is not in the database was archived. Ids are UUIDv7,
// which carry when the row was created, and a row created after the cutoff cannot have finished
// before it. An id that never existed but looks old enough also reads as archived.
export function wasArchived(id: string, now: Date, executionRetentionDays: number): boolean {
  const hex = id.replaceAll("-", "").toLowerCase();
  if (!/^[0-9a-f]{12}7[0-9a-f]{3}[89ab][0-9a-f]{15}$/.test(hex)) return false;
  return Number.parseInt(hex.slice(0, 12), 16) < daysBefore(now, executionRetentionDays).getTime();
}

// A key only answers retries of the same request, which come within minutes. Keys of requests
// that never completed (`pending`) are deleted too.
export async function purgeIdempotencyKeys(db: Db, before: Date): Promise<number> {
  for (let total = 0; ; ) {
    const batch = db
      .select({ principal: idempotencyKeys.principal, key: idempotencyKeys.key })
      .from(idempotencyKeys)
      .where(lt(idempotencyKeys.createdAt, before))
      .limit(KEY_DELETE_BATCH);
    const deleted = await db
      .delete(idempotencyKeys)
      .where(sql`(${idempotencyKeys.principal}, ${idempotencyKeys.key}) in (${batch})`)
      .returning({ key: idempotencyKeys.key });
    total += deleted.length;
    if (deleted.length < KEY_DELETE_BATCH) return total;
  }
}

// Archives and deletes the pipeline runs and executions that finished before `before`. A pipeline
// run goes together with the runs it was retried from and as (`retry_of`), since a retry reuses the
// node executions that succeeded in the run before it: a family goes once all its runs and their
// executions finished before `before`.
export async function archiveExecutions(
  deps: RetentionDeps,
  before: Date,
  shouldStop: () => boolean = () => false,
): Promise<ArchiveResult> {
  const result: ArchiveResult = { pipelineRuns: 0, executions: 0, objects: 0, done: false };
  for (const step of [archiveFamilies, archiveStandaloneExecutions]) {
    for (;;) {
      if (shouldStop()) return result;
      const archived = await step(deps, before);
      if (!archived) break;
      result.pipelineRuns += archived.pipelineRuns;
      result.executions += archived.executions;
      result.objects += archived.objects;
    }
  }
  return { ...result, done: true };
}

type Batch = Omit<ArchiveResult, "done">;

async function archiveStandaloneExecutions(
  { db, archive }: RetentionDeps,
  before: Date,
): Promise<Batch | null> {
  const ids = (
    await db
      .select({ id: executions.id })
      .from(executions)
      .where(and(isNull(executions.pipelineRunId), lt(executions.finishedAt, before)))
      .orderBy(asc(executions.id))
      .limit(EXECUTION_BATCH)
  ).map((r) => r.id);
  if (ids.length === 0) return null;
  const objects = await put(archive, "executions", await fetchExecutions(db, ids));
  await db.delete(executions).where(inArray(executions.id, ids));
  return { pipelineRuns: 0, executions: ids.length, objects };
}

async function archiveFamilies(
  { db, archive }: RetentionDeps,
  before: Date,
): Promise<Batch | null> {
  const picked = await pickFamilies(db, before);
  if (!picked) return null;
  const { runIds, executionIds } = picked;
  const runs = await fetchInChunks(runIds, (ids) =>
    db
      .select()
      .from(pipelineRuns)
      .where(inArray(pipelineRuns.id, ids))
      .orderBy(asc(pipelineRuns.id)),
  );
  const nodes = await db
    .select()
    .from(pipelineRunNodes)
    .where(inArray(pipelineRunNodes.pipelineRunId, runIds))
    .orderBy(asc(pipelineRunNodes.pipelineRunId), asc(pipelineRunNodes.nodeId));
  const nodeExecutions = await fetchExecutions(db, executionIds);
  const objects =
    (await put(archive, "pipeline_runs", runs)) +
    (await put(archive, "pipeline_run_nodes", nodes)) +
    (await put(archive, "executions", nodeExecutions));
  await db.transaction(async (tx) => {
    await tx.delete(pipelineRunNodes).where(inArray(pipelineRunNodes.pipelineRunId, runIds));
    await tx.delete(executions).where(inArray(executions.pipelineRunId, runIds));
    await tx.delete(pipelineRuns).where(inArray(pipelineRuns.id, runIds));
  });
  return {
    pipelineRuns: runIds.length,
    executions: executionIds.length,
    objects,
  };
}

// The runs of as many families (up to FAMILY_BATCH) as can be deleted in one transaction, and
// their executions. A single family too big for that is an error: deleting it in parts would leave
// it half archived.
async function pickFamilies(db: Db, before: Date) {
  for (let limit = FAMILY_BATCH; ; limit = Math.ceil(limit / 2)) {
    const runIds = (
      await db
        .select({ id: pipelineRuns.id })
        .from(pipelineRuns)
        .where(sql`${pipelineRuns.id} in (${archivableFamilies(before, limit)})`)
        .orderBy(asc(pipelineRuns.id))
    ).map((r) => r.id);
    if (runIds.length === 0) return null;
    const executionIds = (
      await db
        .select({ id: executions.id })
        .from(executions)
        .where(inArray(executions.pipelineRunId, runIds))
        .orderBy(asc(executions.id))
    ).map((r) => r.id);
    const [nodes] = await db
      .select({ count: count() })
      .from(pipelineRunNodes)
      .where(inArray(pipelineRunNodes.pipelineRunId, runIds));
    const rows = runIds.length + executionIds.length + (nodes?.count ?? 0);
    if (rows <= MAX_TRANSACTION_ROWS) return { runIds, executionIds };
    if (limit === 1) {
      throw new Error(
        `the pipeline runs retried from or as ${runIds[0]} have ${rows} rows, more than one transaction can delete (${MAX_TRANSACTION_ROWS})`,
      );
    }
  }
}

// The ids of the runs in up to `limit` retry families (the run that is not a retry, and the runs
// retried from it, recursively) whose runs and executions all finished before `before`.
function archivableFamilies(before: Date, limit: number) {
  const at = sql`${before.toISOString()}::timestamptz`;
  return sql`
    with recursive family (id, root) as (
      select id, id from pipeline_runs where retry_of is null and created_at < ${at}
      union all
      select r.id, f.root from pipeline_runs r join family f on r.retry_of = f.id
    ),
    roots as (
      select f.root from family f join pipeline_runs p on p.id = f.id
      group by f.root
      having bool_and(coalesce(p.finished_at < ${at}, false))
        and not exists (
          select 1 from executions e join family m on e.pipeline_run_id = m.id
          where m.root = f.root and (e.finished_at is null or e.finished_at >= ${at})
        )
      order by f.root
      limit ${limit}
    )
    select family.id from family join roots using (root)`;
}

const fetchExecutions = (db: Db, ids: string[]) =>
  fetchInChunks(ids, (chunk) =>
    db.select().from(executions).where(inArray(executions.id, chunk)).orderBy(asc(executions.id)),
  );

async function fetchInChunks<T>(ids: string[], fetch: (ids: string[]) => Promise<T[]>) {
  const rows: T[] = [];
  for (let i = 0; i < ids.length; i += FETCH) rows.push(...(await fetch(ids.slice(i, i + FETCH))));
  return rows;
}

type ArchivedRow = { createdAt: Date } & (
  | { id: string }
  | { pipelineRunId: string; nodeId: string }
);

// `<table>/<yyyy>/<mm>/<dd>/<first row>.jsonl.gz`, dated by when the first row was created. A batch
// archived again (deleting failed after the objects were written) overwrites the same objects.
export function archiveKey(table: string, first: ArchivedRow) {
  const date = first.createdAt.toISOString().slice(0, 10).replaceAll("-", "/");
  const name = "id" in first ? first.id : `${first.pipelineRunId}.${first.nodeId}`;
  return `${table}/${date}/${name}.jsonl.gz`;
}

// The number of objects written (none for no rows).
async function put(archive: ArchiveStore, table: string, rows: ArchivedRow[]) {
  const [first] = rows;
  if (!first) return 0;
  const lines = rows.map((r) => `${JSON.stringify(r)}\n`).join("");
  await archive.put(archiveKey(table, first), gzipSync(lines));
  return 1;
}
