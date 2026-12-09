import { describe, expect, test } from "vitest";
import type { ActiveSchedule } from "../src/config/repository.ts";
import { schedulerNameFor } from "../src/config/scheduler-name.ts";
import { type SchedulerTargets, syncSchedules, toScheduleSpec } from "../src/config/sync.ts";
import type { ScheduleSpec } from "../src/ports/index.ts";
import { MemoryScheduleRegistry } from "../src/ports/memory.ts";

const targets: SchedulerTargets = {
  jobRunnerArn: "arn:aws:states:ap-northeast-1:123456789012:stateMachine:job-runner",
  pipelineStarterArn: "arn:aws:lambda:ap-northeast-1:123456789012:function:pipeline-starter",
  roleArn: "arn:aws:iam::123456789012:role/scheduler",
  deadLetterArn: "arn:aws:sqs:ap-northeast-1:123456789012:dlq",
};

const active = (overrides: Partial<ActiveSchedule> = {}): ActiveSchedule => ({
  id: "schedule-1",
  schedulerName: "job.a.hourly",
  targetType: "job",
  targetId: "job-1",
  description: null,
  expression: "rate(1 hour)",
  timezone: "Asia/Tokyo",
  enabled: true,
  startAt: null,
  endAt: null,
  activeUntil: null,
  ...overrides,
});

describe("toScheduleSpec", () => {
  test("targets the job runner with ids only", () => {
    expect(toScheduleSpec(active(), targets)).toEqual({
      name: "job.a.hourly",
      description: null,
      expression: "rate(1 hour)",
      timezone: "Asia/Tokyo",
      state: "ENABLED",
      startAt: null,
      endAt: null,
      target: {
        arn: targets.jobRunnerArn,
        roleArn: targets.roleArn,
        input: JSON.stringify({
          trigger: "scheduled",
          jobId: "job-1",
          scheduleId: "schedule-1",
          scheduledAt: "<aws.scheduler.scheduled-time>",
        }),
        deadLetterArn: targets.deadLetterArn,
        maxRetryAttempts: 3,
        maxEventAgeSeconds: 3600,
      },
    });
  });

  test("targets the pipeline starter and maps state and window", () => {
    const spec = toScheduleSpec(
      active({
        targetType: "pipeline",
        targetId: "p-1",
        enabled: false,
        description: "Nightly",
        startAt: new Date("2026-01-01T00:00:00Z"),
        endAt: new Date("2027-01-01T00:00:00Z"),
      }),
      { ...targets, deadLetterArn: null },
    );
    expect(spec).toMatchObject({
      description: "Nightly",
      state: "DISABLED",
      startAt: "2026-01-01T00:00:00.000Z",
      endAt: "2027-01-01T00:00:00.000Z",
      target: { arn: targets.pipelineStarterArn, deadLetterArn: null },
    });
    expect(JSON.parse(spec.target.input)).toMatchObject({ pipelineId: "p-1" });
  });
});

describe("toScheduleSpec of an activated schedule", () => {
  const now = new Date("2026-12-01T10:00:00Z");
  const at = (iso: string) => new Date(iso);
  const stateAt = (overrides: Partial<ActiveSchedule>) => {
    const { state, endAt } = toScheduleSpec(active({ enabled: false, ...overrides }), targets, now);
    return { state, endAt };
  };

  test("runs a disabled schedule until the activation ends, by Scheduler's end date", () => {
    expect(stateAt({ activeUntil: at("2026-12-01T10:30:00Z") })).toEqual({
      state: "ENABLED",
      endAt: "2026-12-01T10:30:00.000Z",
    });
  });

  test("keeps it disabled, without that end date, once the activation is over", () => {
    expect(stateAt({ activeUntil: now })).toEqual({ state: "DISABLED", endAt: null });
    expect(stateAt({ activeUntil: at("2026-12-01T09:59:59Z") })).toEqual({
      state: "DISABLED",
      endAt: null,
    });
    expect(
      stateAt({ activeUntil: at("2026-12-01T09:00:00Z"), endAt: at("2027-01-01T00:00:00Z") }),
    ).toEqual({ state: "DISABLED", endAt: "2027-01-01T00:00:00.000Z" });
  });

  test("ends at the schedule's own end date when that comes first", () => {
    const endAt = at("2026-12-01T10:10:00Z");
    expect(stateAt({ activeUntil: at("2026-12-01T10:30:00Z"), endAt })).toEqual({
      state: "ENABLED",
      endAt: "2026-12-01T10:10:00.000Z",
    });
    expect(
      stateAt({ activeUntil: at("2026-12-01T10:30:00Z"), endAt: at("2026-12-01T11:00:00Z") }),
    ).toEqual({ state: "ENABLED", endAt: "2026-12-01T10:30:00.000Z" });
  });

  test("leaves an enabled schedule as configured", () => {
    expect(
      stateAt({ enabled: true, activeUntil: at("2026-12-01T10:30:00Z"), endAt: null }),
    ).toEqual({ state: "ENABLED", endAt: null });
  });
});

describe("syncSchedules", () => {
  const spec = (name: string, expression = "rate(1 hour)"): ScheduleSpec =>
    toScheduleSpec(active({ schedulerName: name, expression }), targets);

  test("creates, updates and deletes to match", async () => {
    const registry = new MemoryScheduleRegistry();
    await registry.create(spec("keep"));
    await registry.create(spec("change"));
    await registry.create(spec("orphan"));
    const result = await syncSchedules(registry, [
      spec("keep"),
      spec("change", "rate(2 hours)"),
      spec("new"),
    ]);
    expect(result).toEqual({
      created: ["new"],
      updated: ["change"],
      deleted: ["orphan"],
      failed: [],
    });
    expect([...registry.schedules.keys()].sort()).toEqual(["change", "keep", "new"]);
    expect(registry.schedules.get("change")?.expression).toBe("rate(2 hours)");
  });

  test("does nothing when in sync, even if the registry returns keys in another order", async () => {
    const registry = new MemoryScheduleRegistry();
    const { target, ...rest } = spec("a");
    registry.schedules.set("a", { target: { ...target }, ...rest } as ScheduleSpec);
    expect(await syncSchedules(registry, [spec("a")])).toEqual({
      created: [],
      updated: [],
      deleted: [],
      failed: [],
    });
  });

  test("keeps going after failures and reports them", async () => {
    const registry = new MemoryScheduleRegistry();
    await registry.create(spec("bad-update"));
    await registry.create(spec("bad-delete"));
    registry.failing.add("bad-create").add("bad-update").add("bad-delete");
    const result = await syncSchedules(registry, [
      spec("bad-create"),
      spec("bad-update", "rate(5 minutes)"),
      spec("ok"),
    ]);
    expect(result).toEqual({
      created: ["ok"],
      updated: [],
      deleted: [],
      failed: [
        { name: "bad-create", action: "create", message: "injected failure for bad-create" },
        { name: "bad-update", action: "update", message: "injected failure for bad-update" },
        { name: "bad-delete", action: "delete", message: "injected failure for bad-delete" },
      ],
    });
  });

  test("reports non-Error rejections", async () => {
    const registry = new MemoryScheduleRegistry();
    registry.create = () => Promise.reject("boom");
    const result = await syncSchedules(registry, [spec("a")]);
    expect(result.failed).toEqual([{ name: "a", action: "create", message: "boom" }]);
  });
});

describe("MemoryScheduleRegistry", () => {
  test("behaves like EventBridge Scheduler for duplicates and missing schedules", async () => {
    const registry = new MemoryScheduleRegistry();
    const s = toScheduleSpec(active(), targets);
    await expect(registry.update(s)).rejects.toThrow("does not exist");
    await registry.create(s);
    await expect(registry.create(s)).rejects.toThrow("already exists");
    await registry.delete(s.name);
    await registry.delete(s.name);
    expect(await registry.list()).toEqual([]);
  });
});

test("schedulerNameFor keeps short names readable and hashes long ones", () => {
  expect(schedulerNameFor("job", "daily-report", "weekday")).toBe("job.daily-report.weekday");
  const long = schedulerNameFor("pipeline", "a".repeat(63), "b".repeat(63));
  expect(long).toHaveLength(64);
  expect(long).toMatch(/^pipeline\.a+-[0-9a-f]{8}$/);
  expect(schedulerNameFor("pipeline", "a".repeat(63), "c".repeat(63))).not.toBe(long);
});
