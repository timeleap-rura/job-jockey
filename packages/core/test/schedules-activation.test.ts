import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { loadActiveSchedules } from "../src/config/repository.ts";
import { toScheduleSpec } from "../src/config/sync.ts";
import { auditLogs, jobs, pipelines, schedules } from "../src/db/schema.ts";
import { ExecutionServiceError } from "../src/executions/errors.ts";
import type { Actor } from "../src/executions/manual.ts";
import { getJob } from "../src/executions/query.ts";
import { MemoryScheduleRegistry } from "../src/ports/memory.ts";
import {
  activateSchedule,
  deactivateSchedule,
  type ScheduleActivationDeps,
} from "../src/schedules/activation.ts";
import { createTestDb } from "../src/testing/db.ts";
import { insertJob } from "./support/executions.ts";

const alice: Actor = { type: "user", id: "sub-alice", name: "google_alice" };
const bob: Actor = { type: "user", id: "sub-bob", name: "google_bob" };
const now = new Date("2026-12-01T10:00:00.500Z");
const later = (minutes: number) => new Date(now.getTime() + minutes * 60_000);
const demo = { targetType: "job", target: "demo", schedule: "every-minute" } as const;

let deps: ScheduleActivationDeps & { registry: MemoryScheduleRegistry };
let close: () => Promise<void>;

async function insertSchedule(
  targetType: "job" | "pipeline",
  targetId: string,
  name: string,
  values: Partial<typeof schedules.$inferInsert> = {},
) {
  await deps.db.insert(schedules).values({
    targetType,
    targetId,
    name,
    expression: "rate(1 minute)",
    timezone: "UTC",
    enabled: false,
    activation: { maxMinutes: 30 },
    schedulerName: `${targetType}.x.${name}`,
    ...values,
  });
}

beforeEach(async () => {
  const testDb = await createTestDb();
  close = testDb.close;
  deps = {
    db: testDb.db,
    registry: new MemoryScheduleRegistry(),
    targets: {
      jobRunnerArn: "arn:aws:states:ap-northeast-1:123456789012:stateMachine:job-runner",
      pipelineStarterArn: "arn:aws:lambda:ap-northeast-1:123456789012:function:pipeline-starter",
      roleArn: "arn:aws:iam::123456789012:role/scheduler",
      deadLetterArn: null,
    },
  };
  const job = await insertJob(deps.db, "demo");
  await insertSchedule("job", job.id, "every-minute");
  await insertSchedule("job", job.id, "plain", { activation: null });
  await insertSchedule("job", job.id, "always", { enabled: true });
  const [pipeline] = await deps.db
    .insert(pipelines)
    .values({
      name: "etl",
      ownerTeam: "platform",
      nodes: [{ id: "demo", job: "demo", dependsOn: [], triggerRule: "all_success", input: {} }],
      concurrency: { policy: "allow", max: 1 },
      timeoutSec: 3600,
    })
    .returning();
  await insertSchedule("pipeline", pipeline?.id as string, "every-minute");
  // In Scheduler as config apply left them: disabled.
  for (const s of await loadActiveSchedules(deps.db)) {
    await deps.registry.create(toScheduleSpec(s, deps.targets, now));
  }
});
afterEach(async () => {
  vi.restoreAllMocks();
  await close();
});

const rejection = async (p: Promise<unknown>) => {
  const e = await p.catch((err: unknown) => err);
  expect(e).toBeInstanceOf(ExecutionServiceError);
  const { code, message } = e as ExecutionServiceError;
  return { code, message };
};
const inScheduler = (name: string) => {
  const spec = deps.registry.schedules.get(name);
  return { state: spec?.state, endAt: spec?.endAt };
};
const audits = () => deps.db.select().from(auditLogs).orderBy(auditLogs.at);

describe("activateSchedule", () => {
  test("runs the schedule from now for the minutes asked, in Scheduler right away, and audits", async () => {
    const view = await activateSchedule(deps, { ...demo, minutes: 30, actor: alice }, now);
    // From the whole second, as Scheduler keeps its end date.
    const until = "2026-12-01T10:30:00.000Z";
    expect(view).toMatchObject({
      name: "every-minute",
      enabled: false,
      activation: { maxMinutes: 30 },
      activeUntil: until,
      activatedBy: "user:google_alice",
    });
    expect(inScheduler("job.x.every-minute")).toEqual({ state: "ENABLED", endAt: until });
    expect(inScheduler("job.x.plain")).toEqual({ state: "DISABLED", endAt: null });
    expect(await audits()).toEqual([
      expect.objectContaining({
        actor: "user:google_alice",
        actorType: "user",
        action: "schedule.activate",
        resourceType: "schedule",
        resourceId: "job/demo/every-minute",
        detail: { job: "demo", schedule: "every-minute", minutes: 30, activeUntil: until },
      }),
    ]);
    // What the job page shows (as of a minute later).
    vi.useFakeTimers({ toFake: ["Date"], now: later(1) });
    const job = await getJob(deps.db, "demo");
    vi.useRealTimers();
    expect(job?.schedules.find((s) => s.name === "every-minute")?.activeUntil).toBe(until);
  });

  test("starts over from now when activated again, to extend or shorten it", async () => {
    await activateSchedule(deps, { ...demo, minutes: 30, actor: alice }, now);
    const view = await activateSchedule(deps, { ...demo, minutes: 5, actor: bob }, later(20));
    expect(view).toMatchObject({
      activeUntil: "2026-12-01T10:25:00.000Z",
      activatedBy: "user:google_bob",
    });
    expect(inScheduler("job.x.every-minute")).toEqual({
      state: "ENABLED",
      endAt: "2026-12-01T10:25:00.000Z",
    });
    expect((await audits())[1]?.detail).toEqual({
      job: "demo",
      schedule: "every-minute",
      minutes: 5,
      activeUntil: "2026-12-01T10:25:00.000Z",
      replaced: "2026-12-01T10:30:00.000Z",
    });
    // An activation that ended is not "replaced".
    await activateSchedule(deps, { ...demo, minutes: 1, actor: bob }, later(60));
    expect((await audits())[2]?.detail).not.toHaveProperty("replaced");
  });

  test("activates pipeline schedules too", async () => {
    const view = await activateSchedule(
      deps,
      { targetType: "pipeline", target: "etl", schedule: "every-minute", minutes: 1, actor: alice },
      now,
    );
    expect(view).toMatchObject({ targetType: "pipeline", target: "etl" });
    expect(inScheduler("pipeline.x.every-minute")).toEqual({
      state: "ENABLED",
      endAt: "2026-12-01T10:01:00.000Z",
    });
    expect(inScheduler("job.x.every-minute").state).toBe("DISABLED");
  });

  test("allows 1 to maxMinutes whole minutes", async () => {
    for (const minutes of [0, 31, 1.5, -1]) {
      expect(
        await rejection(activateSchedule(deps, { ...demo, minutes, actor: alice }, now)),
      ).toEqual({
        code: "invalid",
        message: `schedule "job/demo/every-minute" can be activated for 1 to 30 minutes, not ${minutes}`,
      });
    }
    for (const minutes of [1, 30]) {
      await expect(
        activateSchedule(deps, { ...demo, minutes, actor: alice }, now),
      ).resolves.toMatchObject({
        activeUntil: later(minutes).toISOString().replace(".500", ".000"),
      });
    }
  });

  test("refuses schedules whose config has no activation, and enabled ones", async () => {
    expect(
      await rejection(
        activateSchedule(deps, { ...demo, schedule: "plain", minutes: 1, actor: alice }, now),
      ),
    ).toEqual({
      code: "invalid",
      message: 'schedule "job/demo/plain" cannot be activated: its config has no activation',
    });
    expect(
      await rejection(
        activateSchedule(deps, { ...demo, schedule: "always", minutes: 1, actor: alice }, now),
      ),
    ).toEqual({
      code: "invalid",
      message: 'schedule "job/demo/always" is enabled, so it runs already',
    });
    expect(await audits()).toEqual([]);
    expect((await deps.db.select().from(schedules)).every((s) => s.activeUntil === null)).toBe(
      true,
    );
  });

  test("does not find schedules of other targets, deleted ones, or of deleted jobs", async () => {
    const cases = [
      { ...demo, schedule: "nope" },
      { ...demo, target: "nope" },
      { ...demo, targetType: "pipeline" as const },
    ];
    for (const ref of cases) {
      expect(
        await rejection(activateSchedule(deps, { ...ref, minutes: 1, actor: alice }, now)),
      ).toMatchObject({ code: "not_found" });
    }
    await deps.db.update(jobs).set({ deletedAt: now }).where(eq(jobs.name, "demo"));
    expect(
      await rejection(activateSchedule(deps, { ...demo, minutes: 1, actor: alice }, now)),
    ).toEqual({ code: "not_found", message: 'job "demo" has no schedule "every-minute"' });
    await deps.db.update(jobs).set({ deletedAt: null }).where(eq(jobs.name, "demo"));
    await deps.db
      .update(schedules)
      .set({ deletedAt: now })
      .where(eq(schedules.name, "every-minute"));
    expect(
      await rejection(activateSchedule(deps, { ...demo, minutes: 1, actor: alice }, now)),
    ).toMatchObject({ code: "not_found" });
  });

  test("keeps the activation when Scheduler cannot be updated, for the reconciler to apply", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    deps.registry.failing.add("job.x.every-minute");
    const view = await activateSchedule(deps, { ...demo, minutes: 10, actor: alice }, now);
    expect(view.activeUntil).toBe("2026-12-01T10:10:00.000Z");
    expect(inScheduler("job.x.every-minute").state).toBe("DISABLED");
    expect(error).toHaveBeenCalledWith(expect.stringContaining("job.x.every-minute"));
  });
});

describe("deactivateSchedule", () => {
  test("ends the activation, disables the schedule in Scheduler right away, and audits", async () => {
    await activateSchedule(deps, { ...demo, minutes: 30, actor: alice }, now);
    const view = await deactivateSchedule(deps, { ...demo, actor: bob }, later(5));
    expect(view).toMatchObject({ activeUntil: null, activatedBy: null, enabled: false });
    expect(inScheduler("job.x.every-minute")).toEqual({ state: "DISABLED", endAt: null });
    expect((await audits())[1]).toMatchObject({
      actor: "user:google_bob",
      action: "schedule.deactivate",
      resourceId: "job/demo/every-minute",
      detail: { job: "demo", schedule: "every-minute", activeUntil: "2026-12-01T10:30:00.000Z" },
    });
  });

  test("refuses schedules that are not activated, or no longer", async () => {
    const message = 'schedule "job/demo/every-minute" is not activated';
    expect(await rejection(deactivateSchedule(deps, { ...demo, actor: bob }, now))).toEqual({
      code: "conflict",
      message,
    });
    await activateSchedule(deps, { ...demo, minutes: 30, actor: alice }, now);
    expect(await rejection(deactivateSchedule(deps, { ...demo, actor: bob }, later(30)))).toEqual({
      code: "conflict",
      message,
    });
    expect(
      await rejection(deactivateSchedule(deps, { ...demo, target: "nope", actor: bob }, now)),
    ).toMatchObject({ code: "not_found" });
  });
});

test("an activation that has ended is not shown", async () => {
  await activateSchedule(
    deps,
    { ...demo, minutes: 30, actor: alice },
    new Date(Date.now() - 31 * 60_000),
  );
  const job = await getJob(deps.db, "demo");
  expect(job?.schedules.find((s) => s.name === "every-minute")).toMatchObject({
    activation: { maxMinutes: 30 },
    activeUntil: null,
    activatedBy: null,
  });
});
