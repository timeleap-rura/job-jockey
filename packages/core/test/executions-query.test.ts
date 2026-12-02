import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { Db } from "../src/db/client.ts";
import { jobs, schedules } from "../src/db/schema.ts";
import {
  getExecution,
  getJob,
  listExecutions,
  listJobs,
  listSchedules,
} from "../src/executions/query.ts";
import { createTestDb } from "../src/testing/db.ts";
import { functionArn } from "./support/config.ts";
import { insertExecution, insertJob, insertSchedule } from "./support/executions.ts";

let db: Db;
let close: () => Promise<void>;

beforeEach(async () => {
  ({ db, close } = await createTestDb());
});
afterEach(async () => {
  await close();
});

describe("jobs and schedules", () => {
  test("list active jobs with their active schedules", async () => {
    const ingest = await insertJob(db, "ingest", { logConfig: { logGroup: "/custom" } });
    const report = await insertJob(db, "report", { description: "daily" });
    await insertJob(db, "gone", { deletedAt: new Date() });
    await insertSchedule(db, ingest.id, "hourly", { a: 1 });
    const removed = await insertSchedule(db, ingest.id, "removed");
    await db.update(schedules).set({ deletedAt: new Date() }).where(eq(schedules.id, removed.id));
    await insertSchedule(db, report.id, "daily");

    const list = await listJobs(db);
    expect(list.map((j) => j.name)).toEqual(["ingest", "report"]);
    expect(list[0]).toEqual({
      name: "ingest",
      description: null,
      ownerTeam: "platform",
      runner: "lambda",
      target: { functionArn: functionArn("ingest") },
      input: { from: "job" },
      timeoutSeconds: 600,
      retry: { maxAttempts: 0, intervalSeconds: 30, backoffRate: 2 },
      concurrency: { policy: "allow", max: 1 },
      notifications: [],
      manualRun: { overridable: ["input", "timeoutSeconds"] },
      logGroup: "/custom",
      schedules: [
        {
          targetType: "job",
          target: "ingest",
          name: "hourly",
          description: null,
          expression: "rate(1 hour)",
          timezone: "UTC",
          enabled: true,
          input: { a: 1 },
          startAt: null,
          endAt: null,
          activation: null,
          activeUntil: null,
          activatedBy: null,
        },
      ],
      updatedAt: ingest.updatedAt.toISOString(),
      runningCount: 0,
      pendingCount: 0,
    });
    expect(list[1]?.logGroup).toBeNull();

    expect((await getJob(db, "report"))?.schedules.map((s) => s.name)).toEqual(["daily"]);
    expect(await getJob(db, "gone")).toBeNull();
    expect(await getJob(db, "nope")).toBeNull();
  });

  test("count the executions of each job that are running or pending", async () => {
    const ingest = await insertJob(db, "ingest");
    await insertJob(db, "report");
    await insertExecution(db, ingest.id, { status: "RUNNING" });
    await insertExecution(db, ingest.id, { status: "RUNNING" });
    await insertExecution(db, ingest.id, { status: "PENDING" });
    await insertExecution(db, ingest.id, { status: "SUCCEEDED" });

    const counts = (j?: { name: string; runningCount: number; pendingCount: number } | null) =>
      j && [j.name, j.runningCount, j.pendingCount];
    expect((await listJobs(db)).map(counts)).toEqual([
      ["ingest", 2, 1],
      ["report", 0, 0],
    ]);
    expect(counts(await getJob(db, "ingest"))).toEqual(["ingest", 2, 1]);
    expect(counts(await getJob(db, "report"))).toEqual(["report", 0, 0]);
  });

  test("list schedules, optionally of one target", async () => {
    const ingest = await insertJob(db, "ingest");
    const report = await insertJob(db, "report");
    await insertSchedule(db, ingest.id, "hourly");
    await insertSchedule(db, report.id, "daily");
    const deleted = await insertJob(db, "gone");
    await insertSchedule(db, deleted.id, "orphan");
    await db.update(jobs).set({ deletedAt: new Date() }).where(eq(jobs.id, deleted.id));

    expect((await listSchedules(db)).map((s) => `${s.target}/${s.name}`)).toEqual([
      "ingest/hourly",
      "report/daily",
    ]);
    expect((await listSchedules(db, { target: "report" })).map((s) => s.name)).toEqual(["daily"]);
    expect(await listSchedules(db, { targetType: "job", target: "nope" })).toEqual([]);
    expect(await listSchedules(db, { targetType: "pipeline" })).toEqual([]);
  });
});

describe("executions", () => {
  test("show the job, schedule and what the run used", async () => {
    const job = await insertJob(db, "ingest");
    const schedule = await insertSchedule(db, job.id);
    const scheduled = await insertExecution(db, job.id, {
      trigger: "scheduled",
      triggeredBy: "scheduler",
      scheduleId: schedule.id,
      status: "SUCCEEDED",
      jobSnapshot: { input: { a: 1 }, timeoutSeconds: 60 },
      output: { ok: true },
      scheduledAt: new Date("2026-10-24T01:00:00Z"),
      startedAt: new Date("2026-10-24T01:00:01Z"),
      finishedAt: new Date("2026-10-24T01:00:02Z"),
    });
    expect(await getExecution(db, scheduled.id)).toEqual({
      id: scheduled.id,
      job: "ingest",
      trigger: "scheduled",
      triggeredBy: "scheduler",
      schedule: "hourly",
      pipelineRunId: null,
      nodeId: null,
      status: "SUCCEEDED",
      override: null,
      input: { a: 1 },
      timeoutSeconds: 60,
      error: null,
      output: { ok: true },
      attempts: [],
      scheduledAt: "2026-10-24T01:00:00.000Z",
      queuedAt: null,
      startedAt: "2026-10-24T01:00:01.000Z",
      finishedAt: "2026-10-24T01:00:02.000Z",
      createdAt: scheduled.createdAt.toISOString(),
    });
    const pending = await insertExecution(db, job.id);
    expect(await getExecution(db, pending.id)).toMatchObject({
      input: null,
      timeoutSeconds: null,
      output: null,
      startedAt: null,
    });
    expect(await getExecution(db, crypto.randomUUID())).toBeNull();
  });

  test("list newest first with filters and cursor pagination", async () => {
    const ingest = await insertJob(db, "ingest");
    const report = await insertJob(db, "report");
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const e = await insertExecution(db, ingest.id, {
        status: i % 2 === 0 ? "SUCCEEDED" : "FAILED",
        createdAt: new Date(Date.UTC(2026, 9, 24, 0, i)),
      });
      ids.push(e.id);
    }
    // Same creation time as the newest: ordered by id among themselves, and never skipped.
    const tie = await insertExecution(db, ingest.id, {
      createdAt: new Date(Date.UTC(2026, 9, 24, 0, 4)),
    });
    await insertExecution(db, report.id);

    const newestFirst = [...ids].reverse();
    const all = [tie.id, newestFirst[0] as string].sort().reverse().concat(newestFirst.slice(1));

    const pages: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await listExecutions(db, { job: "ingest", limit: 2, cursor });
      pages.push(...page.items.map((e) => e.id));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(pages).toEqual(all);

    expect(
      (await listExecutions(db, { job: "ingest", status: "FAILED" })).items.map((e) => e.id),
    ).toEqual([ids[3], ids[1]]);
    const window = await listExecutions(db, {
      from: new Date(Date.UTC(2026, 9, 24, 0, 1)),
      to: new Date(Date.UTC(2026, 9, 24, 0, 2)),
    });
    expect(window.items.map((e) => e.id)).toEqual([ids[2], ids[1]]);
    expect((await listExecutions(db)).items).toHaveLength(7);
  });
});
