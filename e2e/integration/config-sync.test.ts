// Config apply end to end, as in an AWS environment: the config-apply / config-plan / reconciler
// bundles run against PostgreSQL (migrated by the migrate bundle's migrations) and MiniStack with
// infra/envs/local applied by Terraform. Also runs the jojo CLI against the same stack.
import { execFile } from "node:child_process";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
  DeleteScheduleCommand,
  GetScheduleCommand,
  SchedulerClient,
  UpdateScheduleCommand,
} from "@aws-sdk/client-scheduler";
import {
  AwsScheduleRegistry,
  configServiceFromEnv,
  scheduleActivationFromEnv,
} from "@job-jockey/core/aws";
import { type ConfigResult, syncFromDatabase } from "@job-jockey/core/config";
import { runMigrations } from "@job-jockey/core/db";
import { activateSchedule, deactivateSchedule } from "@job-jockey/core/schedules";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import pg from "pg";
import type { StartedTestContainer } from "testcontainers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readConfigFiles } from "../support/environment.ts";
import {
  ACCOUNT_ID,
  applyLocalInfra,
  awsEnv,
  clientConfig,
  startMiniStack,
} from "../support/ministack.ts";
import { bundles, localConfigDir, repoRoot } from "../support/paths.ts";

const execFileAsync = promisify(execFile);

type Handler = (event: unknown) => Promise<ConfigResult>;

let postgres: StartedPostgreSqlContainer;
let ministack: StartedTestContainer;
let endpoint: string;
let pool: pg.Pool;
let env: Record<string, string>;
let files: Record<string, string>;

beforeAll(async () => {
  [postgres, { container: ministack, endpoint }] = await Promise.all([
    new PostgreSqlContainer("postgres:16-alpine").start(),
    startMiniStack(),
  ]);
  await runMigrations(
    { driver: "postgres", url: postgres.getConnectionUri() },
    join(bundles.migrate, "migrations"),
  );
  pool = new pg.Pool({ connectionString: postgres.getConnectionUri() });
  env = {
    ...(await applyLocalInfra(endpoint)),
    ...awsEnv(endpoint),
    ENV_NAME: "local",
    DATABASE_URL: postgres.getConnectionUri(),
  };
  // The bundles read their settings from process.env, like on Lambda.
  Object.assign(process.env, env);
  files = await readConfigFiles(localConfigDir);
});

afterAll(async () => {
  await pool?.end();
  await Promise.all([postgres?.stop(), ministack?.stop()]);
});

// A query string loads a separate instance of the module, so each bundle sees the environment as it
// is at import time (config-plan reads CONFIG_APPLY_MODE then).
const load = async (dir: string, instance: string) =>
  (
    (await import(`${pathToFileURL(join(dir, "index.mjs")).href}?${instance}`)) as {
      handler: Handler;
    }
  ).handler;

const registry = () =>
  new AwsScheduleRegistry(
    env.SCHEDULE_GROUP as string,
    new SchedulerClient(clientConfig(endpoint)),
  );
const query = async (sql: string) => (await pool.query(sql)).rows;

describe("config sync", () => {
  it("plans, applies, and re-applies without changes", async () => {
    const configApply = await load(bundles.configApply, "apply");

    const plan = await configApply({ mode: "plan", files });
    expect(plan).toMatchObject({ env: "local", mode: "plan", ok: true, errors: [] });
    expect(plan.plan?.changes.map((c) => `${c.action} ${c.kind} ${c.name}`)).toEqual([
      "create destination local-alerts",
      "create job extract",
      "create job load",
      "create pipeline sample-etl",
      "create schedule job/extract/every-5-minutes",
      "create schedule pipeline/sample-etl/nightly",
    ]);
    expect(await query("select * from jobs")).toEqual([]);

    const applied = await configApply({
      mode: "apply",
      files,
      gitSha: "abc123",
      actor: "github:e2e",
    });
    expect(applied).toMatchObject({ ok: true, revisionId: expect.any(String) });
    expect(applied.sync).toEqual({
      created: ["job.extract.every-5-minutes", "pipeline.sample-etl.nightly"],
      updated: [],
      deleted: [],
      failed: [],
    });

    const [job] = await query("select id, name from jobs where name = 'extract'");
    const [schedule] = await query(
      "select id from schedules where scheduler_name = 'job.extract.every-5-minutes'",
    );
    const scheduler = new SchedulerClient(clientConfig(endpoint));
    const created = await scheduler.send(
      new GetScheduleCommand({
        GroupName: env.SCHEDULE_GROUP,
        Name: "job.extract.every-5-minutes",
      }),
    );
    expect(created).toMatchObject({
      ScheduleExpression: "rate(5 minutes)",
      State: "ENABLED",
      Target: {
        Arn: env.JOB_RUNNER_ARN,
        RoleArn: env.SCHEDULER_ROLE_ARN,
        DeadLetterConfig: { Arn: env.SCHEDULER_DLQ_ARN },
      },
    });
    expect(JSON.parse(created.Target?.Input as string)).toEqual({
      trigger: "scheduled",
      jobId: job.id,
      scheduleId: schedule.id,
      scheduledAt: "<aws.scheduler.scheduled-time>",
    });

    const again = await configApply({
      mode: "apply",
      files,
      gitSha: "abc123",
      actor: "github:e2e",
    });
    expect(again).toMatchObject({ ok: true, revisionId: null, plan: { changes: [] } });
    expect(again.sync).toEqual({ created: [], updated: [], deleted: [], failed: [] });
    expect(await query("select git_sha, applied_by from config_revisions")).toEqual([
      { git_sha: "abc123", applied_by: "github:e2e" },
    ]);
  });

  it("serializes concurrent applies", async () => {
    // Two merges deploying at once: without the lock both would insert the new job.
    const configApply = await load(bundles.configApply, "apply");
    const withJob = {
      ...files,
      "jobs/concurrent.yaml": (files["jobs/load.yaml"] as string).replace(
        "name: load",
        "name: concurrent",
      ),
    };
    const results = await Promise.all(
      ["sha-1", "sha-2"].map((gitSha) =>
        configApply({ mode: "apply", files: withJob, gitSha, actor: "github:e2e" }),
      ),
    );
    expect(results.map((r) => r.ok)).toEqual([true, true]);
    expect(results.filter((r) => r.revisionId !== null)).toHaveLength(1);
    expect(await query("select count(*)::int as n from jobs where name = 'concurrent'")).toEqual([
      { n: 1 },
    ]);
    // Back to the sample config for the following tests.
    await configApply({ mode: "apply", files, gitSha: "abc123", actor: "github:e2e" });
  });

  it("rejects targets that are missing or not managed, without writing", async () => {
    const configApply = await load(bundles.configApply, "apply");
    const job = (name: string, fn: string) =>
      (files["jobs/load.yaml"] as string)
        .replace("name: load", `name: ${name}`)
        .replace("function:sample-job", `function:${fn}`);
    const result = await configApply({
      mode: "apply",
      files: { ...files, "jobs/ghost.yaml": job("ghost", "does-not-exist") },
      gitSha: "def456",
      actor: "github:e2e",
    });
    expect(result).toMatchObject({ ok: false, plan: null });
    expect(result.errors).toEqual([
      {
        file: "jobs/ghost.yaml",
        path: "spec.target.functionArn",
        message:
          "arn:aws:lambda:ap-northeast-1:000000000000:function:does-not-exist does not exist",
      },
    ]);
    expect(await query("select name from jobs where name = 'ghost'")).toEqual([]);
  });

  it("config-plan refuses to apply", async () => {
    process.env.CONFIG_APPLY_MODE = "plan";
    try {
      const configPlan = await load(bundles.configApply, "plan");
      await expect(configPlan({ mode: "apply", files, gitSha: "x", actor: "y" })).rejects.toThrow(
        "this function only plans",
      );
      expect((await configPlan({ mode: "plan", files })).plan).toEqual({ changes: [] });
    } finally {
      delete process.env.CONFIG_APPLY_MODE;
    }
  });

  it("the reconciler repairs schedules changed or deleted by hand", async () => {
    const scheduler = new SchedulerClient(clientConfig(endpoint));
    const group = env.SCHEDULE_GROUP;
    await scheduler.send(
      new DeleteScheduleCommand({ GroupName: group, Name: "job.extract.every-5-minutes" }),
    );
    const nightly = await scheduler.send(
      new GetScheduleCommand({ GroupName: group, Name: "pipeline.sample-etl.nightly" }),
    );
    await scheduler.send(
      new UpdateScheduleCommand({
        GroupName: group,
        Name: "pipeline.sample-etl.nightly",
        ScheduleExpression: nightly.ScheduleExpression,
        ScheduleExpressionTimezone: nightly.ScheduleExpressionTimezone,
        FlexibleTimeWindow: { Mode: "OFF" },
        State: "DISABLED",
        Target: nightly.Target,
      }),
    );

    const reconciler = await load(bundles.reconciler, "reconcile");
    expect(await reconciler({})).toEqual({
      schedules: {
        created: ["job.extract.every-5-minutes"],
        updated: ["pipeline.sample-etl.nightly"],
        deleted: [],
        failed: [],
      },
      executions: { finished: [], failed: [] },
      pipelineRuns: { finished: [], failed: [] },
      notifications: {
        finished: { claimed: 0, queued: 0 },
        longRunning: { claimed: 0, queued: 0 },
      },
    });
    const after = await registry().list();
    expect(after.map((s) => [s.name, s.state]).sort()).toEqual([
      ["job.extract.every-5-minutes", "ENABLED"],
      ["pipeline.sample-etl.nightly", "ENABLED"],
    ]);
  });

  it("runs an activated schedule until the activation ends, and then disables it", async () => {
    const configApply = await load(bundles.configApply, "apply");
    const withDemo = {
      ...files,
      "jobs/extract.yaml": (files["jobs/extract.yaml"] as string).replace(
        "  notifications:",
        "    - name: every-minute\n      rate: 1 minute\n      enabled: false\n      activation: { maxMinutes: 30 }\n  notifications:",
      ),
    };
    await configApply({ mode: "apply", files: withDemo, gitSha: "act1", actor: "github:e2e" });
    const scheduler = new SchedulerClient(clientConfig(endpoint));
    const get = () =>
      scheduler.send(
        new GetScheduleCommand({ GroupName: env.SCHEDULE_GROUP, Name: "job.extract.every-minute" }),
      );
    expect((await get()).State).toBe("DISABLED");

    const deps = scheduleActivationFromEnv(env);
    const ref = { targetType: "job", target: "extract", schedule: "every-minute" } as const;
    const actor = { type: "user", id: "sub-e2e", name: "e2e" } as const;
    const view = await activateSchedule(deps, { ...ref, minutes: 30, actor });
    const until = new Date(view.activeUntil as string);
    expect(await get()).toMatchObject({ State: "ENABLED", EndDate: until });
    // Scheduler gives the end date back as it was set, so syncs leave it as it is meanwhile.
    const config = configServiceFromEnv(env);
    const unchanged = { created: [], updated: [], deleted: [], failed: [] };
    expect(await syncFromDatabase(config)).toEqual(unchanged);
    // Once it has ended, the next sync disables it and drops the end date, and the one after
    // changes nothing.
    const after = new Date(until.getTime() + 1000);
    const disabled = async () => {
      const { State, EndDate } = await get();
      return { State, EndDate };
    };
    expect((await syncFromDatabase(config, after)).updated).toEqual(["job.extract.every-minute"]);
    expect(await disabled()).toEqual({ State: "DISABLED", EndDate: undefined });
    expect(await syncFromDatabase(config, after)).toEqual(unchanged);

    // Stopped early, from an activation that is running in Scheduler.
    const again = await activateSchedule(deps, { ...ref, minutes: 5, actor });
    expect(await get()).toMatchObject({
      State: "ENABLED",
      EndDate: new Date(again.activeUntil as string),
    });
    await deactivateSchedule(deps, { ...ref, actor });
    expect(await disabled()).toEqual({ State: "DISABLED", EndDate: undefined });
    expect(await syncFromDatabase(config)).toEqual(unchanged);

    // Back to the sample config for the following tests.
    await configApply({ mode: "apply", files, gitSha: "abc123", actor: "github:e2e" });
  });

  it("removes what was deleted from the config", async () => {
    const configApply = await load(bundles.configApply, "apply");
    const { "pipelines/sample-etl.yaml": _, ...withoutPipeline } = files;
    const result = await configApply({
      mode: "apply",
      files: withoutPipeline,
      gitSha: "ghi789",
      actor: "github:e2e",
    });
    expect(result.plan?.changes.map((c) => `${c.action} ${c.kind} ${c.name}`)).toEqual([
      "delete pipeline sample-etl",
      "delete schedule pipeline/sample-etl/nightly",
    ]);
    expect(result.sync?.deleted).toEqual(["pipeline.sample-etl.nightly"]);
    expect((await registry().list()).map((s) => s.name)).toEqual(["job.extract.every-5-minutes"]);
    expect(await query("select name from pipelines where deleted_at is null")).toEqual([]);
  });
});

describe("jojo", () => {
  const jojo = (...args: string[]) =>
    execFileAsync("node", [join(repoRoot, "apps/jojo/src/cli.ts"), ...args], {
      cwd: repoRoot,
      env: { ...process.env, ...env },
    }).then(
      ({ stdout }) => ({ code: 0, stdout }),
      (e: { code: number; stdout: string }) => ({ code: e.code, stdout: e.stdout }),
    );

  it("validates the local sample config", async () => {
    expect(await jojo("validate", "--config-dir", localConfigDir)).toEqual({
      code: 0,
      stdout: "local: ok (2 jobs, 1 pipelines, 1 notification destinations)\n",
    });
  });

  it("diffs and applies in-process with --local", async () => {
    const diff = await jojo("diff", "--env", "local", "--local", "--config-dir", localConfigDir);
    expect(diff).toEqual({
      code: 0,
      stdout:
        "+ pipeline sample-etl\n+ schedule pipeline/sample-etl/nightly\n\nPlan: 2 to create, 0 to update, 0 to delete.\n",
    });
    const apply = await jojo(
      "apply",
      "--env",
      "local",
      "--local",
      "--config-dir",
      localConfigDir,
      "--git-sha",
      "jkl012",
      "--actor",
      "local:e2e",
    );
    expect(apply.code).toBe(0);
    expect(apply.stdout).toContain("Scheduler: 1 created, 0 updated, 0 deleted, 0 failed.");
    expect(
      (await jojo("diff", "--env", "local", "--local", "--config-dir", localConfigDir)).stdout,
    ).toBe("No changes.\n");
  });

  it("exits with 1 on config errors", async () => {
    const result = await jojo("diff", "--env", "prd", "--local", "--config-dir", localConfigDir);
    expect(result).toEqual({
      code: 1,
      stdout: 'error: envs/prd.yaml: environment "prd" is not defined\n',
    });
  });
});

describe("job-jockey's own jobs", () => {
  it("config-apply refuses a config without the retention job that jojo init writes", async () => {
    // The local stack does not deploy the retention Lambda; any managed function stands in for it.
    // The sample jobs run that function too, so they are left out.
    const retentionArn = `arn:aws:lambda:ap-northeast-1:${ACCOUNT_ID}:function:sample-job`;
    const withoutJobs = Object.fromEntries(
      Object.entries(files).filter(([path]) => !/^(jobs|pipelines)\//.test(path)),
    );
    process.env.RETENTION_FUNCTION_ARN = retentionArn;
    try {
      const configApply = await load(bundles.configApply, "system-jobs");
      const apply = (config: Record<string, string>) =>
        configApply({ mode: "apply", files: config, gitSha: "mno345", actor: "github:e2e" });

      const refused = await apply(withoutJobs);
      expect(refused).toMatchObject({ ok: false, revisionId: null });
      expect(refused.errors).toEqual([
        expect.objectContaining({
          file: "jobs/job-jockey-retention.yaml",
          message: expect.stringContaining(`no job runs the retention Lambda ${retentionArn}`),
        }),
      ]);

      const dir = await mkdtemp(join(tmpdir(), "jojo-init-"));
      await execFileAsync("node", [join(repoRoot, "apps/jojo/src/cli.ts"), "init"], { cwd: dir });
      const written = await readFile(join(dir, "config/jobs/job-jockey-retention.yaml"), "utf8");
      const applied = await apply({
        ...withoutJobs,
        "jobs/job-jockey-retention.yaml": written.replace(
          "job-jockey-${ENV}-retention",
          "sample-job",
        ),
      });
      expect(applied).toMatchObject({ ok: true, errors: [] });
      expect(applied.sync?.created).toEqual(["job.job-jockey-retention.daily"]);
      expect(
        await query("select target, timeout_sec from jobs where name = 'job-jockey-retention'"),
      ).toEqual([{ target: { functionArn: retentionArn }, timeout_sec: 900 }]);
    } finally {
      delete process.env.RETENTION_FUNCTION_ARN;
    }
  });
});
