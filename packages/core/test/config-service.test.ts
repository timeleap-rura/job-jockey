import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { MANAGED_TAG } from "../src/config/check.ts";
import {
  applyConfig,
  type ConfigServiceDeps,
  planConfig,
  syncFromDatabase,
} from "../src/config/service.ts";
import { RETENTION_JOB_FILE, retentionJobFile } from "../src/config/system.ts";
import {
  auditLogs,
  configRevisions,
  jobs,
  notificationDestinations,
  pipelines,
  schedules,
} from "../src/db/schema.ts";
import {
  MemoryResourceInspector,
  MemoryScheduleRegistry,
  MemorySecretStore,
} from "../src/ports/memory.ts";
import { createTestDb } from "../src/testing/db.ts";
import { ACCOUNT, baseFiles, envFile, functionArn, jobFile, REGION } from "./support/config.ts";

const info = { gitSha: "abc123", actor: "github:octocat" };

let deps: ConfigServiceDeps & {
  registry: MemoryScheduleRegistry;
  inspector: MemoryResourceInspector;
  secrets: MemorySecretStore;
};
let close: () => Promise<void>;

beforeEach(async () => {
  const testDb = await createTestDb();
  close = testDb.close;
  const managed = { [MANAGED_TAG]: "true" };
  deps = {
    db: testDb.db,
    registry: new MemoryScheduleRegistry(),
    inspector: new MemoryResourceInspector()
      .add(functionArn("ingest"), managed)
      .add(functionArn("report"), managed)
      .add(functionArn("extra"), managed),
    secrets: new MemorySecretStore().add("job-jockey/slack/alerts"),
    env: "dev",
    accountId: ACCOUNT,
    region: REGION,
    targets: {
      jobRunnerArn: "arn:aws:states:ap-northeast-1:123456789012:stateMachine:job-runner",
      pipelineStarterArn: "arn:aws:lambda:ap-northeast-1:123456789012:function:pipeline-starter",
      roleArn: "arn:aws:iam::123456789012:role/scheduler",
      deadLetterArn: null,
    },
    systemJobs: { retentionFunctionArn: null },
  };
});

afterEach(async () => {
  await close();
});

const activeJobs = () => deps.db.select().from(jobs);

describe("planConfig", () => {
  test("shows the changes without writing anything", async () => {
    const result = await planConfig(deps, baseFiles());
    expect(result).toMatchObject({
      env: "dev",
      mode: "plan",
      ok: true,
      errors: [],
      revisionId: null,
      sync: null,
    });
    expect(result.plan?.changes).toHaveLength(6);
    expect(await activeJobs()).toEqual([]);
    expect(deps.registry.schedules.size).toBe(0);
  });

  test("reports config errors and resource check errors", async () => {
    const invalid = await planConfig(deps, { ...baseFiles(), "jobs/x.yaml": "nope" });
    expect(invalid).toMatchObject({ ok: false, plan: null });
    expect(invalid.errors[0]).toMatchObject({ file: "jobs/x.yaml" });

    deps.secrets.values.clear();
    const unchecked = await planConfig(deps, baseFiles());
    expect(unchecked).toMatchObject({ ok: false, plan: null });
    expect(unchecked.errors).toEqual([
      expect.objectContaining({ message: 'secret "job-jockey/slack/alerts" does not exist' }),
    ]);
  });

  test("only accepts the environment it runs in", async () => {
    const result = await planConfig({ ...deps, env: "prd" }, baseFiles());
    expect(result.errors).toEqual([
      { file: "envs/prd.yaml", path: "", message: 'environment "prd" is not defined' },
    ]);
  });
});

describe("system jobs", () => {
  const retentionArn = functionArn("job-jockey-dev-retention");
  const withRetention = () => ({ ...baseFiles(), [RETENTION_JOB_FILE]: retentionJobFile() });

  beforeEach(() => {
    deps.inspector.add(retentionArn, { [MANAGED_TAG]: "true" });
    deps.systemJobs = { retentionFunctionArn: retentionArn };
  });

  test("applies the retention job that jojo init writes", async () => {
    const result = await applyConfig(deps, withRetention(), info);
    expect(result).toMatchObject({ ok: true, errors: [] });
    expect(result.sync?.created).toContain("job.job-jockey-retention.daily");
    const retention = (await activeJobs()).find((j) => j.name === "job-jockey-retention");
    expect(retention).toMatchObject({ target: { functionArn: retentionArn }, timeoutSec: 900 });
  });

  test("refuses a config where no job runs retention, without writing", async () => {
    const error = {
      file: RETENTION_JOB_FILE,
      path: "",
      message: expect.stringContaining(`no job runs the retention Lambda ${retentionArn}`),
    };
    expect((await planConfig(deps, baseFiles())).errors).toEqual([error]);
    const disabled = {
      ...withRetention(),
      "envs/dev.yaml": envFile(
        "dev",
        `variables:\n  AWS_REGION: ${REGION}\n  AWS_ACCOUNT_ID: "${ACCOUNT}"\njobs:\n  job-jockey-retention:\n    enabled: false`,
      ),
    };
    expect(await applyConfig(deps, disabled, info)).toMatchObject({ ok: false, errors: [error] });
    expect(await activeJobs()).toEqual([]);
  });

  test("any job may run retention, and nothing is required where it is not deployed", async () => {
    const renamed = {
      ...baseFiles(),
      "jobs/archive.yaml": retentionJobFile().replace(
        "name: job-jockey-retention",
        "name: archive",
      ),
    };
    expect((await planConfig(deps, renamed)).ok).toBe(true);
    deps.systemJobs = { retentionFunctionArn: null };
    expect((await planConfig(deps, baseFiles())).ok).toBe(true);
  });
});

describe("applyConfig", () => {
  test("writes the config, a revision and an audit log, then syncs the scheduler", async () => {
    const result = await applyConfig(deps, baseFiles(), info);
    expect(result).toMatchObject({ mode: "apply", ok: true, errors: [] });
    expect(result.revisionId).toEqual(expect.any(String));
    expect(result.sync).toEqual({
      created: ["job.ingest.hourly", "pipeline.nightly.nightly"],
      updated: [],
      deleted: [],
      failed: [],
    });

    const [revision] = await deps.db.select().from(configRevisions);
    expect(revision).toMatchObject({
      id: result.revisionId,
      gitSha: "abc123",
      appliedBy: "github:octocat",
    });
    expect(revision?.diff).toEqual(result.plan);

    const jobRows = await activeJobs();
    expect(jobRows.map((j) => j.name).sort()).toEqual(["ingest", "report"]);
    const ingest = jobRows.find((j) => j.name === "ingest")!;
    expect(ingest).toMatchObject({
      runner: "lambda",
      target: { functionArn: functionArn("ingest") },
      timeoutSec: 3600,
      configRevisionId: result.revisionId,
      deletedAt: null,
    });
    const [pipeline] = await deps.db.select().from(pipelines);
    expect(pipeline?.nodes).toEqual([
      { id: "ingest", job: "ingest", dependsOn: [], triggerRule: "all_success", input: {} },
      { id: "report", job: "report", dependsOn: ["ingest"], triggerRule: "all_success", input: {} },
    ]);
    expect(await deps.db.select().from(notificationDestinations)).toMatchObject([
      { name: "alerts", type: "slack_webhook", secretName: "job-jockey/slack/alerts" },
    ]);

    const scheduleRows = await deps.db.select().from(schedules);
    const hourly = scheduleRows.find((s) => s.name === "hourly")!;
    expect(hourly).toMatchObject({
      targetType: "job",
      targetId: ingest.id,
      schedulerName: "job.ingest.hourly",
    });

    const spec = deps.registry.schedules.get("job.ingest.hourly")!;
    expect(spec).toMatchObject({ expression: "rate(1 hour)", timezone: "UTC", state: "ENABLED" });
    expect(JSON.parse(spec.target.input)).toEqual({
      trigger: "scheduled",
      jobId: ingest.id,
      scheduleId: hourly.id,
      scheduledAt: "<aws.scheduler.scheduled-time>",
    });

    expect(await deps.db.select().from(auditLogs)).toMatchObject([
      {
        actor: "github:octocat",
        actorType: "ci",
        action: "config.apply",
        resourceId: result.revisionId,
        detail: { gitSha: "abc123", create: 6, update: 0, delete: 0 },
      },
    ]);
  });

  test("re-applying the same config writes no revision", async () => {
    await applyConfig(deps, baseFiles(), info);
    const again = await applyConfig(deps, baseFiles(), info);
    expect(again).toMatchObject({ ok: true, revisionId: null, plan: { changes: [] } });
    expect(again.sync).toEqual({ created: [], updated: [], deleted: [], failed: [] });
    expect(await deps.db.select().from(configRevisions)).toHaveLength(1);
    expect((await planConfig(deps, baseFiles())).plan).toEqual({ changes: [] });
  });

  test("updates in place, keeping ids, and syncs the changed schedule", async () => {
    await applyConfig(deps, baseFiles(), info);
    const [before] = await deps.db.select().from(jobs).where(eq(jobs.name, "ingest"));
    const files = baseFiles();
    files["jobs/ingest.yaml"] = (files["jobs/ingest.yaml"] as string)
      .replace("rate: 1 hour", "rate: 2 hours\n      enabled: false")
      .replace("  runner: lambda", "  timeoutSeconds: 60\n  runner: lambda");
    files["notifications/alerts.yaml"] = (files["notifications/alerts.yaml"] as string).replace(
      '"#alerts"',
      '"#renamed"',
    );

    const result = await applyConfig(deps, files, { gitSha: "def456", actor: "github:octocat" });
    expect(result.plan?.changes.map((c) => `${c.action} ${c.kind} ${c.name}`)).toEqual([
      "update destination alerts",
      "update job ingest",
      "update schedule job/ingest/hourly",
    ]);
    const [after] = await deps.db.select().from(jobs).where(eq(jobs.name, "ingest"));
    expect(after).toMatchObject({
      id: before?.id,
      timeoutSec: 60,
      configRevisionId: result.revisionId,
    });
    expect(after?.updatedAt.getTime()).toBeGreaterThanOrEqual(before?.updatedAt.getTime() ?? 0);
    expect(result.sync?.updated).toEqual(["job.ingest.hourly"]);
    expect(deps.registry.schedules.get("job.ingest.hourly")).toMatchObject({
      expression: "rate(2 hours)",
      state: "DISABLED",
    });
    const [destination] = await deps.db.select().from(notificationDestinations);
    expect(destination?.channelLabel).toBe("#renamed");
  });

  test("deletes softly, removes schedules, and allows re-creating the same names", async () => {
    await applyConfig(deps, baseFiles(), info);
    const files = baseFiles();
    delete files["pipelines/nightly.yaml"];
    delete files["jobs/report.yaml"];
    delete files["notifications/alerts.yaml"];
    files["jobs/ingest.yaml"] = jobFile("ingest");

    const result = await applyConfig(deps, files, info);
    expect(result.ok).toBe(true);
    expect(result.sync?.deleted.sort()).toEqual(["job.ingest.hourly", "pipeline.nightly.nightly"]);
    expect(deps.registry.schedules.size).toBe(0);
    const report = (await activeJobs()).find((j) => j.name === "report");
    expect(report?.deletedAt).toBeInstanceOf(Date);
    expect((await deps.db.select().from(pipelines))[0]?.deletedAt).toBeInstanceOf(Date);
    expect((await deps.db.select().from(schedules)).every((s) => s.deletedAt !== null)).toBe(true);
    expect(await deps.db.select().from(notificationDestinations)).toEqual([]);

    const recreated = await applyConfig(deps, baseFiles(), info);
    expect(recreated.plan?.changes.filter((c) => c.action === "create")).toHaveLength(5);
    const reports = (await activeJobs()).filter((j) => j.name === "report");
    expect(reports).toHaveLength(2);
    expect(reports.filter((j) => j.deletedAt === null)).toHaveLength(1);
    expect([...deps.registry.schedules.keys()].sort()).toEqual([
      "job.ingest.hourly",
      "pipeline.nightly.nightly",
    ]);
  });

  test("writes nothing when checks fail", async () => {
    const files = { ...baseFiles(), "jobs/missing.yaml": jobFile("missing") };
    const result = await applyConfig(deps, files, info);
    expect(result).toMatchObject({ ok: false, plan: null, revisionId: null, sync: null });
    expect(result.errors).toEqual([
      expect.objectContaining({
        file: "jobs/missing.yaml",
        message: `${functionArn("missing")} does not exist`,
      }),
    ]);
    expect(await activeJobs()).toEqual([]);
  });

  test("keeps the database when the scheduler sync fails, and a later apply repairs it", async () => {
    deps.registry.failing.add("job.ingest.hourly");
    const first = await applyConfig(deps, baseFiles(), info);
    expect(first.ok).toBe(false);
    expect(first.revisionId).toEqual(expect.any(String));
    expect(first.sync?.failed).toEqual([
      {
        name: "job.ingest.hourly",
        action: "create",
        message: "injected failure for job.ingest.hourly",
      },
    ]);
    expect(await activeJobs()).toHaveLength(2);

    deps.registry.failing.clear();
    const second = await applyConfig(deps, baseFiles(), info);
    expect(second).toMatchObject({ ok: true, revisionId: null });
    expect(second.sync?.created).toEqual(["job.ingest.hourly"]);
  });
});

test("syncFromDatabase repairs drift (what the reconciler does)", async () => {
  await applyConfig(deps, baseFiles(), info);
  deps.registry.schedules.delete("job.ingest.hourly");
  const nightly = deps.registry.schedules.get("pipeline.nightly.nightly")!;
  nightly.state = "DISABLED";
  await deps.registry.create({ ...nightly, name: "manually-added" });

  expect(await syncFromDatabase(deps)).toEqual({
    created: ["job.ingest.hourly"],
    updated: ["pipeline.nightly.nightly"],
    deleted: ["manually-added"],
    failed: [],
  });
  expect(deps.registry.schedules.get("pipeline.nightly.nightly")?.state).toBe("ENABLED");
});

describe("an operator's activation across applies", () => {
  const activatable = (schedule = "enabled: false\n    activation: { maxMinutes: 30 }") =>
    jobFile(
      "ingest",
      `schedules:
  - name: hourly
    rate: 1 hour
    ${schedule}
notifications:
  - on: [failure]
    destination: alerts`,
    );
  const filesWith = (ingest: string | null) => {
    const files = { ...baseFiles() };
    if (ingest === null) files["jobs/ingest.yaml"] = jobFile("ingest");
    else files["jobs/ingest.yaml"] = ingest;
    return files;
  };
  const activeUntil = new Date(Date.now() + 20 * 60_000);
  const hourly = async () => {
    const rows = await deps.db.select().from(schedules).where(eq(schedules.name, "hourly"));
    return rows.map(({ activeUntil, activatedBy, deletedAt }) => ({
      activeUntil,
      activatedBy,
      deleted: deletedAt !== null,
    }));
  };

  beforeEach(async () => {
    await applyConfig(deps, filesWith(activatable()), info);
    await deps.db
      .update(schedules)
      .set({ activeUntil, activatedBy: "user:alice" })
      .where(eq(schedules.name, "hourly"));
    await syncFromDatabase(deps);
  });

  test("stays when the schedule is unchanged or other fields change", async () => {
    expect(deps.registry.schedules.get("job.ingest.hourly")?.state).toBe("ENABLED");
    await applyConfig(deps, filesWith(activatable()), info);
    expect(await hourly()).toEqual([{ activeUntil, activatedBy: "user:alice", deleted: false }]);
    const changed = await applyConfig(
      deps,
      filesWith(
        activatable("enabled: false\n    description: Demo\n    activation: { maxMinutes: 10 }"),
      ),
      info,
    );
    expect(changed.plan?.changes.map((c) => [c.name, c.fields.map((f) => f.field)])).toEqual([
      ["job/ingest/hourly", ["activation", "description"]],
    ]);
    expect(await hourly()).toEqual([{ activeUntil, activatedBy: "user:alice", deleted: false }]);
    expect(deps.registry.schedules.get("job.ingest.hourly")).toMatchObject({
      state: "ENABLED",
      endAt: activeUntil.toISOString(),
    });
  });

  test("ends when the config no longer allows it, or enables the schedule", async () => {
    for (const schedule of ["enabled: false", "activation: { maxMinutes: 30 }"]) {
      await applyConfig(deps, filesWith(activatable(schedule)), info);
      expect(await hourly(), schedule).toEqual([
        { activeUntil: null, activatedBy: null, deleted: false },
      ]);
      await deps.db.update(schedules).set({ activeUntil }).where(eq(schedules.name, "hourly"));
    }
    await applyConfig(deps, filesWith(activatable("enabled: false")), info);
    expect(deps.registry.schedules.get("job.ingest.hourly")).toMatchObject({
      state: "DISABLED",
      endAt: null,
    });
  });

  test("ends with the schedule", async () => {
    await applyConfig(deps, filesWith(null), info);
    expect(await hourly()).toEqual([{ activeUntil: null, activatedBy: null, deleted: true }]);
  });
});
