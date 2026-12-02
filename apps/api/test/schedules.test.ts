// Activating schedules over the API, against real SQL (PGlite) and an in-memory Scheduler.
import { timestampDate } from "@bufbuild/protobuf/wkt";
import { loadActiveSchedules, toScheduleSpec } from "@job-jockey/core/config";
import { type Db, schema } from "@job-jockey/core/db";
import type { ScheduleActivationDeps } from "@job-jockey/core/schedules";
import {
  MemoryLogStore,
  MemoryResourceInspector,
  MemoryScheduleRegistry,
  MemoryWorkflowEngine,
} from "@job-jockey/core/testing";
import { createTestDb } from "@job-jockey/core/testing/db";
import { ScheduleTargetType } from "@job-jockey/proto";
import type { CognitoAccessTokenPayload } from "aws-jwt-verify/jwt-model";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.ts";
import { clientsFor, failure } from "./support.ts";

const claims = (extra: object) =>
  ({
    sub: "sub-1",
    client_id: "spa",
    token_use: "access",
    ...extra,
  }) as unknown as CognitoAccessTokenPayload;

const tokens: Record<string, CognitoAccessTokenPayload> = {
  operator: claims({ username: "google_alice", roles: ["operator"] }),
  viewer: claims({ username: "google_bob", roles: ["viewer"] }),
  m2m: claims({ client_id: "ci", scope: "job-jockey/read job-jockey/execute" }),
  reader: claims({ client_id: "dashboard", scope: "job-jockey/read" }),
};

let db: Db;
let close: () => Promise<void>;
let deps: ScheduleActivationDeps & { registry: MemoryScheduleRegistry };
let app: ReturnType<typeof createApp>;

const schedule = (
  targetType: "job" | "pipeline",
  targetId: string,
  name: string,
  values: Partial<typeof schema.schedules.$inferInsert> = {},
) =>
  db.insert(schema.schedules).values({
    targetType,
    targetId,
    name,
    expression: "rate(1 minute)",
    timezone: "UTC",
    enabled: false,
    activation: { maxMinutes: 30 },
    schedulerName: `${targetType}.demo.${name}`,
    ...values,
  });

beforeEach(async () => {
  ({ db, close } = await createTestDb());
  deps = {
    db,
    registry: new MemoryScheduleRegistry(),
    targets: {
      jobRunnerArn: "arn:aws:states:ap-northeast-1:123456789012:stateMachine:job-runner",
      pipelineStarterArn: "arn:aws:lambda:ap-northeast-1:123456789012:function:pipeline-starter",
      roleArn: "arn:aws:iam::123456789012:role/scheduler",
      deadLetterArn: null,
    },
  };
  app = createApp({
    verifier: {
      verify: async (token) => {
        const c = tokens[token];
        if (!c) throw new Error("invalid");
        return c;
      },
    },
    // Only for reading the schedules back.
    executions: () => ({
      db,
      engine: new MemoryWorkflowEngine(),
      logs: new MemoryLogStore(),
      inspector: new MemoryResourceInspector(),
    }),
    schedules: () => deps,
  });
  const [job] = await db
    .insert(schema.jobs)
    .values({
      name: "demo",
      ownerTeam: "platform",
      runner: "lambda",
      target: { functionArn: "arn:aws:lambda:ap-northeast-1:123456789012:function:demo" },
      timeoutSec: 600,
      concurrency: { policy: "allow", max: 1 },
    })
    .returning();
  await schedule("job", job?.id as string, "every-minute");
  await schedule("job", job?.id as string, "hourly", { enabled: true, activation: null });
  const [pipeline] = await db
    .insert(schema.pipelines)
    .values({
      name: "demo",
      ownerTeam: "platform",
      nodes: [{ id: "demo", job: "demo", dependsOn: [], triggerRule: "all_success", input: {} }],
      concurrency: { policy: "allow", max: 1 },
      timeoutSec: 3600,
    })
    .returning();
  await schedule("pipeline", pipeline?.id as string, "every-minute");
  for (const s of await loadActiveSchedules(db)) {
    await deps.registry.create(toScheduleSpec(s, deps.targets));
  }
});

afterEach(async () => {
  await close();
});

const minutesFromNow = (date: Date) => (date.getTime() - Date.now()) / 60_000;

describe("schedule activations", () => {
  it("activates a job's schedule for the minutes asked, and stops it early", async () => {
    const { jobs } = clientsFor(app, "operator");
    const { schedule: activated } = await jobs.activateJobSchedule({
      name: "demo",
      schedule: "every-minute",
      minutes: 30,
    });
    expect(activated).toMatchObject({
      targetType: ScheduleTargetType.JOB,
      target: "demo",
      name: "every-minute",
      enabled: false,
      activationMaxMinutes: 30,
      activatedBy: "user:google_alice",
    });
    const until = timestampDate(activated?.activeUntil as never);
    expect(minutesFromNow(until)).toBeGreaterThan(29.9);
    expect(minutesFromNow(until)).toBeLessThanOrEqual(30);
    expect(deps.registry.schedules.get("job.demo.every-minute")).toMatchObject({
      state: "ENABLED",
      endAt: until.toISOString(),
    });
    // The job and the schedule list show it too.
    const listed = (await jobs.listSchedules({ target: "demo" })).items;
    expect(listed.map((s) => [s.targetType, s.name, s.activeUntil !== undefined])).toEqual([
      [ScheduleTargetType.JOB, "every-minute", true],
      [ScheduleTargetType.JOB, "hourly", false],
      [ScheduleTargetType.PIPELINE, "every-minute", false],
    ]);
    expect(listed[1]?.activationMaxMinutes).toBeUndefined();

    const { schedule: stopped } = await clientsFor(app, "m2m").jobs.stopJobScheduleActivation({
      name: "demo",
      schedule: "every-minute",
    });
    expect(stopped?.activeUntil).toBeUndefined();
    expect(stopped?.activatedBy).toBeUndefined();
    expect(deps.registry.schedules.get("job.demo.every-minute")?.state).toBe("DISABLED");
  });

  it("activates a pipeline's schedule", async () => {
    const { pipelines } = clientsFor(app, "m2m");
    const { schedule } = await pipelines.activatePipelineSchedule({
      name: "demo",
      schedule: "every-minute",
      minutes: 1,
    });
    expect(schedule).toMatchObject({
      targetType: ScheduleTargetType.PIPELINE,
      activatedBy: "client:ci",
    });
    expect(deps.registry.schedules.get("pipeline.demo.every-minute")?.state).toBe("ENABLED");
    expect(deps.registry.schedules.get("job.demo.every-minute")?.state).toBe("DISABLED");
    await pipelines.stopPipelineScheduleActivation({ name: "demo", schedule: "every-minute" });
    expect(deps.registry.schedules.get("pipeline.demo.every-minute")?.state).toBe("DISABLED");
  });

  it("needs the execute permission", async () => {
    for (const token of ["viewer", "reader"]) {
      const { jobs, pipelines } = clientsFor(app, token);
      const request = { name: "demo", schedule: "every-minute" };
      await failure(jobs.activateJobSchedule({ ...request, minutes: 1 }), 403);
      await failure(jobs.stopJobScheduleActivation(request), 403);
      await failure(pipelines.activatePipelineSchedule({ ...request, minutes: 1 }), 403);
      await failure(pipelines.stopPipelineScheduleActivation(request), 403);
    }
    await failure(
      clientsFor(app).jobs.activateJobSchedule({
        name: "demo",
        schedule: "every-minute",
        minutes: 1,
      }),
      401,
    );
    expect(deps.registry.schedules.get("job.demo.every-minute")?.state).toBe("DISABLED");
  });

  it("answers 400 for minutes out of range, and schedules that cannot be activated", async () => {
    const { jobs } = clientsFor(app, "operator");
    const activate = (schedule: string, minutes: number) =>
      jobs.activateJobSchedule({ name: "demo", schedule, minutes });
    expect((await failure(activate("every-minute", 0), 400)).message).toContain("minutes");
    expect((await failure(activate("every-minute", 1441), 400)).message).toContain("minutes");
    expect((await failure(activate("every-minute", 31), 400)).message).toBe(
      'schedule "job/demo/every-minute" can be activated for 1 to 30 minutes, not 31',
    );
    expect((await failure(activate("hourly", 1), 400)).message).toContain("no activation");
    expect((await failure(activate("Bad_Name", 1), 400)).message).toContain("schedule");
  });

  it("answers 404 for unknown schedules and 409 for stopping one that is not active", async () => {
    const { jobs, pipelines } = clientsFor(app, "operator");
    await failure(jobs.activateJobSchedule({ name: "demo", schedule: "nope", minutes: 1 }), 404);
    await failure(jobs.activateJobSchedule({ name: "nope", schedule: "hourly", minutes: 1 }), 404);
    await failure(
      pipelines.stopPipelineScheduleActivation({ name: "nope", schedule: "every-minute" }),
      404,
    );
    const err = await failure(
      jobs.stopJobScheduleActivation({ name: "demo", schedule: "every-minute" }),
      409,
    );
    expect(err.message).toBe('schedule "job/demo/every-minute" is not activated');
  });
});
