import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { Db } from "../src/db/client.ts";
import { executions, jobs, pipelineRuns, pipelines, schedules } from "../src/db/schema.ts";
import { listSchedules } from "../src/executions/query.ts";
import { startScheduledRun } from "../src/pipelines/operations.ts";
import {
  getPipeline,
  getPipelineRun,
  listPipelineRuns,
  listPipelines,
} from "../src/pipelines/query.ts";
import { MemoryWorkflowEngine } from "../src/ports/memory.ts";
import { createTestDb } from "../src/testing/db.ts";
import { insertJob, insertSchedule } from "./support/executions.ts";
import {
  insertPipeline,
  insertPipelineSchedule,
  node,
  nodeExecution,
} from "./support/pipelines.ts";

let db: Db;
let close: () => Promise<void>;
let engine: MemoryWorkflowEngine;

beforeEach(async () => {
  ({ db, close } = await createTestDb());
  engine = new MemoryWorkflowEngine();
});
afterEach(async () => {
  await close();
});

async function setup() {
  const extract = await insertJob(db, "extract");
  await insertJob(db, "load");
  await insertSchedule(db, extract.id, "hourly");
  const etl = await insertPipeline(db, "etl", [node("extract"), node("load", ["extract"])]);
  const schedule = await insertPipelineSchedule(db, etl.id, { full: true });
  const other = await insertPipeline(db, "another", [node("load")]);
  return { etl, schedule, other };
}

const start = (pipelineId: string, scheduleId: string, scheduledAt: string) =>
  startScheduledRun({ db, engine }, { trigger: "scheduled", pipelineId, scheduleId, scheduledAt });

describe("pipelines", () => {
  test("lists and shows pipelines with their schedules, not deleted ones", async () => {
    const { other } = await setup();
    await insertPipeline(db, "gone", [node("load")], { deletedAt: new Date() });
    const listed = await listPipelines(db);
    expect(listed.map((p) => p.name)).toEqual(["another", "etl"]);
    const etl = await getPipeline(db, "etl");
    expect(etl).toEqual({
      name: "etl",
      description: null,
      ownerTeam: "platform",
      nodes: [node("extract"), node("load", ["extract"])],
      timeoutSeconds: 3600,
      concurrency: { policy: "allow", max: 1 },
      notifications: [],
      manualRun: { overridable: ["input", "timeoutSeconds"] },
      schedules: [
        {
          targetType: "pipeline",
          target: "etl",
          name: "nightly",
          description: null,
          expression: "cron(0 2 * * ? *)",
          timezone: "Asia/Tokyo",
          enabled: true,
          input: { full: true },
          startAt: null,
          endAt: null,
          activation: null,
          activeUntil: null,
          activatedBy: null,
        },
      ],
      updatedAt: expect.any(String),
      runningCount: 0,
      pendingCount: 0,
    });
    expect(listed.find((p) => p.name === "another")?.schedules).toEqual([]);
    expect(await getPipeline(db, "gone")).toBeNull();
    expect(other.name).toBe("another");
  });

  test("count the runs of each pipeline that are running or pending", async () => {
    const { etl, schedule } = await setup();
    const runs = await Promise.all(
      ["01", "02", "03", "04"].map((h) => start(etl.id, schedule.id, `2026-10-24T${h}:00:00Z`)),
    );
    const setStatus = (i: number, status: "PENDING" | "SUCCEEDED") =>
      db
        .update(pipelineRuns)
        .set({ status })
        .where(eq(pipelineRuns.id, runs[i]?.pipelineRunId as string));
    await setStatus(2, "PENDING");
    await setStatus(3, "SUCCEEDED");

    const counts = (p?: { name: string; runningCount: number; pendingCount: number } | null) =>
      p && [p.name, p.runningCount, p.pendingCount];
    expect((await listPipelines(db)).map(counts)).toEqual([
      ["another", 0, 0],
      ["etl", 2, 1],
    ]);
    expect(counts(await getPipeline(db, "etl"))).toEqual(["etl", 2, 1]);
    expect(counts(await getPipeline(db, "another"))).toEqual(["another", 0, 0]);
  });

  test("lists schedules of jobs and pipelines, filtered by target", async () => {
    await setup();
    const names = (items: { targetType: string; target: string; name: string }[]) =>
      items.map((s) => `${s.targetType}/${s.target}/${s.name}`);
    expect(names(await listSchedules(db))).toEqual(["job/extract/hourly", "pipeline/etl/nightly"]);
    expect(names(await listSchedules(db, { targetType: "pipeline" }))).toEqual([
      "pipeline/etl/nightly",
    ]);
    expect(names(await listSchedules(db, { target: "extract" }))).toEqual(["job/extract/hourly"]);
    // Schedules of deleted targets and deleted schedules are left out.
    await db.update(pipelines).set({ deletedAt: new Date() }).where(eq(pipelines.name, "etl"));
    await db.update(schedules).set({ deletedAt: new Date() }).where(eq(schedules.name, "hourly"));
    expect(await listSchedules(db)).toEqual([]);
    expect(await db.select().from(jobs)).toHaveLength(2);
  });
});

describe("pipeline runs", () => {
  test("show a run with each node in definition order", async () => {
    const { etl, schedule } = await setup();
    const { pipelineRunId } = await start(etl.id, schedule.id, "2026-10-24T02:00:00Z");
    const extract = await nodeExecution(db, pipelineRunId, "extract");
    await db
      .update(executions)
      .set({ startedAt: new Date("2026-10-24T02:00:05Z") })
      .where(eq(executions.id, extract?.id as string));

    expect(await getPipelineRun(db, pipelineRunId)).toEqual({
      id: pipelineRunId,
      pipeline: "etl",
      trigger: "scheduled",
      triggeredBy: "scheduler",
      schedule: "nightly",
      status: "RUNNING",
      retryOf: null,
      override: null,
      input: { full: true },
      timeoutSeconds: 3600,
      error: null,
      scheduledAt: "2026-10-24T02:00:00.000Z",
      startedAt: expect.any(String),
      finishedAt: null,
      createdAt: expect.any(String),
      nodes: [
        {
          ...node("extract"),
          status: "RUNNING",
          executionId: extract?.id,
          startedAt: "2026-10-24T02:00:05.000Z",
          finishedAt: null,
        },
        {
          ...node("load", ["extract"]),
          status: "PENDING",
          executionId: null,
          startedAt: null,
          finishedAt: null,
        },
      ],
    });
    expect(await getPipelineRun(db, crypto.randomUUID())).toBeNull();
  });

  test("list runs newest first, filtered and paged", async () => {
    const { etl, schedule, other } = await setup();
    const otherSchedule = await insertPipelineSchedule(db, other.id);
    const a = await start(etl.id, schedule.id, "2026-10-24T02:00:00Z");
    const b = await start(etl.id, schedule.id, "2026-10-25T02:00:00Z");
    const c = await start(other.id, otherSchedule.id, "2026-10-25T02:00:00Z");

    const ids = (page: { items: { id: string }[] }) => page.items.map((r) => r.id);
    expect(ids(await listPipelineRuns(db))).toEqual([
      c.pipelineRunId,
      b.pipelineRunId,
      a.pipelineRunId,
    ]);
    const first = await listPipelineRuns(db, { pipeline: "etl", limit: 1 });
    expect(first).toEqual({
      items: [expect.objectContaining({ id: b.pipelineRunId })],
      nextCursor: b.pipelineRunId,
    });
    expect(
      await listPipelineRuns(db, { pipeline: "etl", cursor: first.nextCursor as string }),
    ).toEqual({ items: [expect.objectContaining({ id: a.pipelineRunId })], nextCursor: null });
    expect(ids(await listPipelineRuns(db, { status: "SUCCEEDED" }))).toEqual([]);
    expect(ids(await listPipelineRuns(db, { status: "RUNNING", pipeline: "another" }))).toEqual([
      c.pipelineRunId,
    ]);
  });
});
