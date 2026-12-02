import { describe, expect, test } from "vitest";
import { findCycle, listEnvironments, loadConfig } from "../src/config/load.ts";
import {
  ACCOUNT,
  baseFiles,
  destinationFile,
  envFile,
  functionArn,
  jobFile,
  pipelineFile,
  REGION,
} from "./support/config.ts";

const errorsOf = (files: Record<string, string>, env = "dev") => {
  const result = loadConfig(files, env);
  expect(result.ok).toBe(false);
  return result.errors;
};

describe("loadConfig", () => {
  test("resolves a valid config with defaults applied", () => {
    const result = loadConfig(baseFiles(), "dev");
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
    const state = result.state!;
    expect(state.env).toBe("dev");
    expect(state.jobs.map((j) => j.name)).toEqual(["ingest", "report"]);

    const ingest = state.jobs[0]!;
    expect(ingest).toEqual({
      name: "ingest",
      description: null,
      ownerTeam: "platform",
      runner: "lambda",
      target: { functionArn: functionArn("ingest") },
      defaultInput: {},
      timeoutSec: 3600,
      retry: { maxAttempts: 0, intervalSeconds: 30, backoffRate: 2 },
      concurrency: { policy: "allow", max: 1 },
      notifications: [{ on: ["failure"], destination: "alerts" }],
      logConfig: null,
      manualRun: { overridable: [] },
      schedules: [
        {
          name: "hourly",
          description: null,
          expression: "rate(1 hour)",
          timezone: "UTC",
          enabled: true,
          input: {},
          startAt: null,
          endAt: null,
          activation: null,
        },
      ],
    });
    expect(state.pipelines[0]).toMatchObject({
      name: "nightly",
      timeoutSec: 86400,
      nodes: [
        { id: "ingest", job: "ingest", dependsOn: [], triggerRule: "all_success", input: {} },
        { id: "report", job: "report", dependsOn: ["ingest"], triggerRule: "all_success" },
      ],
      schedules: [{ name: "nightly", expression: "cron(0 2 * * ? *)", timezone: "Asia/Tokyo" }],
    });
    expect(state.destinations).toEqual([
      {
        name: "alerts",
        type: "slack_webhook",
        secretName: "job-jockey/slack/alerts",
        channelLabel: "#alerts",
      },
    ]);
  });

  test("keeps every field of a fully specified job", () => {
    const files = {
      "envs/dev.yaml": envFile("dev", `variables:\n  AWS_ACCOUNT_ID: "${ACCOUNT}"`),
      "jobs/full.yml": `apiVersion: job-jockey/v1
kind: Job
metadata:
  name: full
  ownerTeam: data
  description: Everything set
spec:
  runner: ecs
  target:
    clusterArn: arn:aws:ecs:${REGION}:${ACCOUNT}:cluster/jobs
    taskDefinitionArn: arn:aws:ecs:${REGION}:${ACCOUNT}:task-definition/full:3
    containerName: main
    subnets: [subnet-0abc]
    securityGroups: [sg-0abc]
  input: { mode: full }
  timeoutSeconds: 600
  retry: { maxAttempts: 2, intervalSeconds: 10, backoffRate: 1.5 }
  concurrency: { policy: skip, max: 2 }
  logs: { logGroup: /ecs/full }
  manualRun: { overridable: [input, timeoutSeconds] }
  schedules:
    - name: weekday
      description: Weekday mornings
      cron: "0   9 ? * MON-FRI *"
      timezone: Asia/Tokyo
      enabled: false
      input: { from: schedule }
      startAt: "2026-01-01T09:00:00+09:00"
      endAt: "2027-01-01T00:00:00Z"
      activation: { maxMinutes: 30 }`,
    };
    const result = loadConfig(files, "dev");
    expect(result.errors).toEqual([]);
    expect(result.state?.jobs[0]).toEqual({
      name: "full",
      description: "Everything set",
      ownerTeam: "data",
      runner: "ecs",
      target: {
        clusterArn: `arn:aws:ecs:${REGION}:${ACCOUNT}:cluster/jobs`,
        taskDefinitionArn: `arn:aws:ecs:${REGION}:${ACCOUNT}:task-definition/full:3`,
        containerName: "main",
        subnets: ["subnet-0abc"],
        securityGroups: ["sg-0abc"],
        assignPublicIp: false,
      },
      defaultInput: { mode: "full" },
      timeoutSec: 600,
      retry: { maxAttempts: 2, intervalSeconds: 10, backoffRate: 1.5 },
      concurrency: { policy: "skip", max: 2 },
      notifications: [],
      logConfig: { logGroup: "/ecs/full" },
      manualRun: { overridable: ["input", "timeoutSeconds"] },
      schedules: [
        {
          name: "weekday",
          description: "Weekday mornings",
          expression: "cron(0 9 ? * MON-FRI *)",
          timezone: "Asia/Tokyo",
          enabled: false,
          input: { from: "schedule" },
          startAt: "2026-01-01T00:00:00.000Z",
          endAt: "2027-01-01T00:00:00.000Z",
          activation: { maxMinutes: 30 },
        },
      ],
    });
  });

  test("substitutes variables, the built-in ENV, and keeps escaped ones literal", () => {
    const files = {
      "envs/stg.yaml": envFile(
        "stg",
        `variables:\n  AWS_ACCOUNT_ID: "${ACCOUNT}"\n  BUCKET: data-stg`,
      ),
      "jobs/a.yaml": jobFile(
        "a",
        'input:\n  bucket: "${BUCKET}"\n  env: "${ENV}"\n  literal: "$${BUCKET}"',
      ),
    };
    const result = loadConfig(files, "stg");
    expect(result.errors).toEqual([]);
    expect(result.state?.jobs[0]?.defaultInput).toEqual({
      bucket: "data-stg",
      env: "stg",
      literal: "${BUCKET}",
    });
  });

  test("reports undefined variables once, with their location", () => {
    const files = {
      ...baseFiles(),
      "jobs/a.yaml": jobFile("a", 'input:\n  x: "${NOPE}"').replace(
        "${AWS_ACCOUNT_ID}",
        "${ACCOUNT}",
      ),
    };
    expect(errorsOf(files)).toEqual([
      {
        file: "jobs/a.yaml",
        path: "spec.target.functionArn",
        message: 'undefined variable "ACCOUNT"',
      },
      { file: "jobs/a.yaml", path: "spec.input.x", message: 'undefined variable "NOPE"' },
    ]);
  });

  test("requires the environment file and its name to match", () => {
    expect(errorsOf(baseFiles(), "prd")).toEqual([
      { file: "envs/prd.yaml", path: "", message: 'environment "prd" is not defined' },
    ]);
    const files = { ...baseFiles(), "envs/dev.yaml": envFile("stg") };
    expect(errorsOf(files)).toContainEqual({
      file: "envs/dev.yaml",
      path: "metadata.name",
      message: 'must be "dev"',
    });
  });

  test("an environment file without spec is valid", () => {
    const result = loadConfig({ "envs/dev.yaml": envFile("dev") }, "dev");
    expect(result).toEqual({
      ok: true,
      errors: [],
      state: { env: "dev", jobs: [], pipelines: [], destinations: [] },
    });
  });

  test("reports YAML syntax errors and invalid environment files", () => {
    expect(errorsOf({ ...baseFiles(), "jobs/a.yaml": "a: [" })).toContainEqual(
      expect.objectContaining({ file: "jobs/a.yaml", path: "" }),
    );
    expect(errorsOf({ "envs/dev.yaml": "a: [" })[0]).toMatchObject({ file: "envs/dev.yaml" });
    expect(errorsOf({ "envs/dev.yaml": envFile("dev", "nope: 1") })).toContainEqual(
      expect.objectContaining({ file: "envs/dev.yaml", path: "spec" }),
    );
  });

  test("defaults maxWaitSeconds for queue, and allows it only there", () => {
    const concurrencyOf = (spec: string) => {
      const result = loadConfig(
        { ...baseFiles(), "jobs/ingest.yaml": jobFile("ingest", spec) },
        "dev",
      );
      return result.state?.jobs.find((j) => j.name === "ingest")?.concurrency;
    };
    expect(concurrencyOf("concurrency: { policy: queue, max: 2 }")).toEqual({
      policy: "queue",
      max: 2,
      maxWaitSeconds: 3600,
    });
    expect(concurrencyOf("concurrency: { policy: queue, maxWaitSeconds: 600 }")).toEqual({
      policy: "queue",
      max: 1,
      maxWaitSeconds: 600,
    });
    const errors = errorsOf({
      ...baseFiles(),
      "jobs/ingest.yaml": jobFile("ingest", "concurrency: { policy: skip, maxWaitSeconds: 600 }"),
    });
    expect(errors).toContainEqual(
      expect.objectContaining({
        path: "spec.concurrency.maxWaitSeconds",
        message: "maxWaitSeconds only applies to policy: queue",
      }),
    );
  });

  test("rejects unknown keys, wrong kinds and bad values with paths", () => {
    const errors = errorsOf({
      ...baseFiles(),
      "jobs/a.yaml": jobFile("a", "timeoutSecond: 10"),
      "jobs/b.yaml": jobFile("b").replace("kind: Job", "kind: Pipeline"),
      "jobs/c.yaml": jobFile("c", "timeoutSeconds: 0\nconcurrency: { policy: fifo }"),
      "jobs/d.yaml": jobFile("d").replace(/functionArn: .*/, "functionArn: not-an-arn"),
      "jobs/e.yaml": jobFile("e").replace("ownerTeam: platform", "ownerTeam: platform\n  extra: 1"),
    });
    const paths = errors.map((e) => `${e.file} ${e.path}`);
    expect(paths).toEqual(
      expect.arrayContaining([
        "jobs/a.yaml spec",
        "jobs/b.yaml kind",
        "jobs/c.yaml spec.timeoutSeconds",
        "jobs/c.yaml spec.concurrency.policy",
        "jobs/d.yaml spec.target.functionArn",
        "jobs/e.yaml metadata",
      ]),
    );
  });

  test("requires names to be lowercase and match the file name", () => {
    const errors = errorsOf({
      ...baseFiles(),
      "jobs/Bad.yaml": jobFile("Bad"),
      "jobs/other.yaml": jobFile("not-other"),
    });
    expect(errors).toContainEqual(
      expect.objectContaining({ file: "jobs/Bad.yaml", path: "metadata.name" }),
    );
    expect(errors).toContainEqual({
      file: "jobs/other.yaml",
      path: "metadata.name",
      message: 'must match the file name "other"',
    });
  });

  test("rejects files outside the known directories and ignores non-YAML files", () => {
    const errors = errorsOf({
      ...baseFiles(),
      "stray.yaml": "a: 1",
      "jobs/nested/x.yaml": "a: 1",
      "templates/x.yaml": "a: 1",
      "README.md": "# config",
    });
    expect(errors).toEqual([
      { file: "jobs/nested/x.yaml", path: "", message: "unexpected YAML file location" },
      { file: "stray.yaml", path: "", message: "unexpected YAML file location" },
      { file: "templates/x.yaml", path: "", message: 'unknown directory "templates"' },
    ]);
  });

  test("rejects the same name defined twice", () => {
    const errors = errorsOf({ ...baseFiles(), "jobs/report.yml": jobFile("report") });
    expect(errors).toEqual([
      {
        file: "jobs/report.yml",
        path: "metadata.name",
        message: 'job "report" is also defined in jobs/report.yaml',
      },
    ]);
  });

  test("validates schedule expressions and time zones", () => {
    const schedule = (body: string) =>
      jobFile("a", `schedules:\n  - name: s\n${body.replace(/^/gm, "    ")}`);
    const cases: [string, string, string][] = [
      ['cron: "0 9 * * *"', "spec.schedules.0.cron", "must have 6 fields"],
      [
        'cron: "0 9 * * MON *"',
        "spec.schedules.0.cron",
        'exactly one of day-of-month and day-of-week must be "?"',
      ],
      [
        'cron: "0 9 ? * ? *"',
        "spec.schedules.0.cron",
        'exactly one of day-of-month and day-of-week must be "?"',
      ],
      ["rate: 1 hours", "spec.schedules.0.rate", 'must be like "1 hour" or "5 minutes"'],
      ["rate: 5 minute", "spec.schedules.0.rate", 'must be like "1 hour" or "5 minutes"'],
      ["rate: 0 minutes", "spec.schedules.0.rate", 'must be like "1 hour" or "5 minutes"'],
      [
        'rate: 1 hour\ncron: "0 9 * * ? *"',
        "spec.schedules.0",
        "exactly one of cron and rate is required",
      ],
      ["timezone: UTC", "spec.schedules.0", "exactly one of cron and rate is required"],
      [
        "rate: 1 hour\ntimezone: Mars/Base",
        "spec.schedules.0.timezone",
        "must be an IANA time zone",
      ],
      ["rate: 1 hour\nstartAt: tomorrow", "spec.schedules.0.startAt", ""],
      [`rate: 1 hour\ndescription: ${"x".repeat(513)}`, "spec.schedules.0.description", ""],
      ["rate: 1 hour\nactivation: { maxMinutes: 0 }", "spec.schedules.0.activation.maxMinutes", ""],
      [
        "rate: 1 hour\nactivation: { maxMinutes: 1441 }",
        "spec.schedules.0.activation.maxMinutes",
        "",
      ],
      [
        "rate: 1 hour\nactivation: { maxMinutes: 1.5 }",
        "spec.schedules.0.activation.maxMinutes",
        "",
      ],
      ["rate: 1 hour\nactivation: {}", "spec.schedules.0.activation.maxMinutes", ""],
      [
        "rate: 1 hour\nactivation: { maxMinutes: 30, minutes: 5 }",
        "spec.schedules.0.activation",
        "minutes",
      ],
    ];
    for (const [body, path, message] of cases) {
      const errors = errorsOf({ ...baseFiles(), "jobs/a.yaml": schedule(body) });
      expect(errors, body).toContainEqual(
        expect.objectContaining({
          file: "jobs/a.yaml",
          path,
          message: expect.stringContaining(message),
        }),
      );
    }
    for (const ok of [
      "rate: 1 minute",
      "rate: 15 minutes",
      "rate: 2 days",
      'cron: "0/5 * * * ? *"',
      `rate: 1 hour\ndescription: ${"x".repeat(512)}`,
      "rate: 1 minute\nenabled: false\nactivation: { maxMinutes: 1 }",
      // Allowed on an enabled schedule too: an environment may disable it (envs/<env>.yaml).
      "rate: 1 minute\nactivation: { maxMinutes: 1440 }",
    ]) {
      expect(loadConfig({ ...baseFiles(), "jobs/a.yaml": schedule(ok) }, "dev").errors, ok).toEqual(
        [],
      );
    }
  });

  test("rejects duplicate schedule names and empty schedule windows", () => {
    const errors = errorsOf({
      ...baseFiles(),
      "jobs/a.yaml": jobFile(
        "a",
        `schedules:
  - { name: s, rate: 1 hour }
  - { name: s, rate: 2 hours, startAt: "2026-02-01T00:00:00Z", endAt: "2026-01-01T00:00:00Z" }`,
      ),
    });
    expect(errors).toEqual([
      { file: "jobs/a.yaml", path: "spec.schedules.1.name", message: 'duplicate schedule "s"' },
      { file: "jobs/a.yaml", path: "spec.schedules.1.endAt", message: "must be after startAt" },
    ]);
  });

  test("checks references to notification destinations", () => {
    const files = { ...baseFiles() };
    delete files["notifications/alerts.yaml"];
    expect(errorsOf(files)).toEqual([
      {
        file: "jobs/ingest.yaml",
        path: "spec.notifications.0.destination",
        message: 'unknown notification destination "alerts"',
      },
    ]);
  });

  test("requires webhook secrets under the job-jockey/ prefix", () => {
    const files = {
      ...baseFiles(),
      "notifications/alerts.yaml": destinationFile("alerts").replace("job-jockey/slack/", "other/"),
    };
    expect(errorsOf(files)).toContainEqual(
      expect.objectContaining({
        path: "spec.slack.webhookSecret",
        message: 'must start with "job-jockey/"',
      }),
    );
  });

  describe("pipelines", () => {
    const withPipeline = (spec: string) => ({
      ...baseFiles(),
      "pipelines/p.yaml": pipelineFile("p", spec),
    });

    test("validate nodes and their dependencies", () => {
      const errors = errorsOf(
        withPipeline(`nodes:
  - { id: a, job: ingest }
  - { id: a, job: missing }
  - { id: b, job: report, dependsOn: [nope] }
  - { id: c, job: report, triggerRule: one_failed }`),
      );
      expect(errors).toEqual([
        { file: "pipelines/p.yaml", path: "spec.nodes.1.id", message: 'duplicate node "a"' },
        {
          file: "pipelines/p.yaml",
          path: "spec.nodes.1.job",
          message: 'unknown job "missing" (or it is disabled in this environment)',
        },
        {
          file: "pipelines/p.yaml",
          path: "spec.nodes.2.dependsOn.0",
          message: 'unknown node "nope"',
        },
        {
          file: "pipelines/p.yaml",
          path: "spec.nodes.3.triggerRule",
          message: "only applies to nodes with dependsOn",
        },
      ]);
    });

    test("reject dependency cycles", () => {
      const errors = errorsOf(
        withPipeline(`nodes:
  - { id: a, job: ingest, dependsOn: [c] }
  - { id: b, job: report, dependsOn: [a] }
  - { id: c, job: report, dependsOn: [b] }`),
      );
      expect(errors).toEqual([
        {
          file: "pipelines/p.yaml",
          path: "spec.nodes",
          message: "dependency cycle: a -> c -> b -> a",
        },
      ]);
    });

    test("accept fan-out and fan-in with trigger rules", () => {
      const result = loadConfig(
        withPipeline(`nodes:
  - { id: a, job: ingest }
  - { id: b, job: report, dependsOn: [a] }
  - { id: c, job: report, dependsOn: [a] }
  - { id: d, job: report, dependsOn: [b, c], triggerRule: all_done, input: { date: "{{ run.scheduledDate }}" } }`),
        "dev",
      );
      expect(result.errors).toEqual([]);
      expect(result.state?.pipelines[1]?.nodes[3]).toEqual({
        id: "d",
        job: "report",
        dependsOn: ["b", "c"],
        triggerRule: "all_done",
        input: { date: "{{ run.scheduledDate }}" },
      });
    });

    test("require at least one node", () => {
      expect(errorsOf(withPipeline("nodes: []"))).toContainEqual(
        expect.objectContaining({ path: "spec.nodes" }),
      );
    });
  });

  describe("environment overrides", () => {
    const withEnv = (spec: string) => ({
      ...baseFiles(),
      "envs/dev.yaml": envFile("dev", `variables:\n  AWS_ACCOUNT_ID: "${ACCOUNT}"\n${spec}`),
    });

    test("disable resources and schedules per environment", () => {
      const result = loadConfig(
        withEnv(`jobs:
  ingest:
    schedules:
      hourly: { enabled: false }
pipelines:
  nightly: { enabled: false }`),
        "dev",
      );
      expect(result.errors).toEqual([]);
      expect(result.state?.pipelines).toEqual([]);
      expect(result.state?.jobs[0]?.schedules[0]?.enabled).toBe(false);
      // Overrides only touch the listed schedules.
      expect(
        loadConfig(withEnv("jobs:\n  ingest: {}"), "dev").state?.jobs[0]?.schedules[0]?.enabled,
      ).toBe(true);
    });

    test("a disabled job cannot be used by a pipeline", () => {
      expect(errorsOf(withEnv("jobs:\n  report: { enabled: false }"))).toEqual([
        {
          file: "pipelines/nightly.yaml",
          path: "spec.nodes.1.job",
          message: 'unknown job "report" (or it is disabled in this environment)',
        },
      ]);
    });

    test("reject overrides of unknown resources and schedules", () => {
      expect(
        errorsOf(
          withEnv(`jobs:
  missing: { enabled: false }
  ingest:
    schedules:
      nope: { enabled: false }
pipelines:
  gone: { enabled: false }`),
        ),
      ).toEqual([
        { file: "envs/dev.yaml", path: "spec.jobs.missing", message: 'unknown job "missing"' },
        {
          file: "envs/dev.yaml",
          path: "spec.jobs.ingest.schedules.nope",
          message: 'unknown schedule "nope"',
        },
        { file: "envs/dev.yaml", path: "spec.pipelines.gone", message: 'unknown pipeline "gone"' },
      ]);
    });
  });
});

test("listEnvironments lists the files under envs/", () => {
  expect(
    listEnvironments({
      "envs/prd.yaml": "",
      "envs/dev.yml": "",
      "envs/README.md": "",
      "jobs/a.yaml": "",
    }),
  ).toEqual(["dev", "prd"]);
});

test("findCycle", () => {
  expect(findCycle([{ id: "a", dependsOn: ["a"] }])).toEqual(["a", "a"]);
  expect(
    findCycle([
      { id: "a", dependsOn: [] },
      { id: "b", dependsOn: ["a", "unknown"] },
    ]),
  ).toBeNull();
});
