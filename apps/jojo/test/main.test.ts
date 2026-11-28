import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type ConfigResult, loadConfig } from "@job-jockey/core/config";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { readConfigDir } from "../src/files.ts";
import { render, run, type TransportFactory, USAGE } from "../src/main.ts";

const ENV = (name: string) => `apiVersion: job-jockey/v1
kind: Environment
metadata:
  name: ${name}
`;
const JOB = `apiVersion: job-jockey/v1
kind: Job
metadata:
  name: hello
  ownerTeam: platform
spec:
  runner: lambda
  target:
    functionArn: arn:aws:lambda:ap-northeast-1:123456789012:function:hello
`;

async function configDir(files: Record<string, string>) {
  const root = await mkdtemp(join(tmpdir(), "jojo-"));
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, "config", path)), { recursive: true });
    await writeFile(join(root, "config", path), content);
  }
  return root;
}

const result = (overrides: Partial<ConfigResult> = {}): ConfigResult => ({
  env: "dev",
  mode: "plan",
  ok: true,
  errors: [],
  plan: { changes: [{ kind: "job", name: "hello", action: "create", fields: [] }] },
  revisionId: null,
  sync: null,
  ...overrides,
});

let out: string;
let err: string;
let cwd: string;
const transport = { plan: vi.fn(), apply: vi.fn() };
const createTransport = vi.fn<TransportFactory>(() => transport);

const jojo = (...argv: string[]) =>
  run(
    argv,
    {
      cwd,
      env: { HOME: "/home/me" },
      stdout: (s) => {
        out += s;
      },
      stderr: (s) => {
        err += s;
      },
    },
    createTransport,
  );

beforeEach(async () => {
  out = "";
  err = "";
  vi.clearAllMocks();
  cwd = await configDir({
    "envs/dev.yaml": ENV("dev"),
    "envs/prd.yaml": ENV("prd"),
    "jobs/hello.yaml": JOB,
  });
  transport.plan.mockResolvedValue(result());
  transport.apply.mockResolvedValue(
    result({
      mode: "apply",
      revisionId: "rev-1",
      sync: { created: ["job.hello.daily"], updated: [], deleted: [], failed: [] },
    }),
  );
});

describe("init", () => {
  const retentionFile = () => readFile(join(cwd, "config/jobs/job-jockey-retention.yaml"), "utf8");

  test("writes the retention job, which runs each environment's retention Lambda", async () => {
    expect(await jojo("init")).toBe(0);
    expect(out).toBe("config/jobs/job-jockey-retention.yaml: written\n");
    // People edit it like any other job: no wrapped lines, the cron quoted, comments kept.
    expect((await retentionFile()).split("\n")).toEqual(
      expect.arrayContaining([
        "  description: Archives and deletes old executions and pipeline runs, and old Idempotency-Keys",
        '      cron: "0 3 * * ? *"',
        "  # The function's timeout. It stops a minute before, and the next run picks up the rest.",
      ]),
    );
    const loaded = loadConfig(
      {
        "envs/dev.yaml": `${ENV("dev")}spec:\n  variables:\n    AWS_REGION: ap-northeast-1\n    AWS_ACCOUNT_ID: "123456789012"\n`,
        "jobs/job-jockey-retention.yaml": await retentionFile(),
      },
      "dev",
    );
    expect(loaded.errors).toEqual([]);
    expect(loaded.state?.jobs).toEqual([
      expect.objectContaining({
        name: "job-jockey-retention",
        target: {
          functionArn:
            "arn:aws:lambda:ap-northeast-1:123456789012:function:job-jockey-dev-retention",
        },
        timeoutSec: 900,
        schedules: [expect.objectContaining({ expression: "cron(0 3 * * ? *)" })],
      }),
    ]);
  });

  test.each([".yaml", ".yml"])("leaves an existing %s file as it is", async (extension) => {
    const root = await configDir({ [`jobs/job-jockey-retention${extension}`]: "mine" });
    cwd = root;
    expect(await jojo("init")).toBe(0);
    expect(out).toBe(`config/jobs/job-jockey-retention${extension}: exists, left as it is\n`);
    expect(
      await readFile(join(root, "config/jobs", `job-jockey-retention${extension}`), "utf8"),
    ).toBe("mine");
  });

  test("creates the config directory", async () => {
    expect(await jojo("init", "--config-dir", "new/config")).toBe(0);
    expect(
      await readFile(join(cwd, "new/config/jobs/job-jockey-retention.yaml"), "utf8"),
    ).toContain("job-jockey-retention");
  });
});

describe("validate", () => {
  test("checks every environment", async () => {
    expect(await jojo("validate")).toBe(0);
    expect(out).toBe(
      "dev: ok (1 jobs, 0 pipelines, 0 notification destinations)\nprd: ok (1 jobs, 0 pipelines, 0 notification destinations)\n",
    );
    expect(createTransport).not.toHaveBeenCalled();
  });

  test("checks one environment and fails on errors", async () => {
    cwd = await configDir({
      "envs/dev.yaml": ENV("dev"),
      "jobs/hello.yaml": JOB.replace("runner: lambda", "runner: k8s"),
    });
    expect(await jojo("validate", "--env", "dev")).toBe(1);
    expect(out).toMatch(/^dev: 1 error\(s\)\nerror: jobs\/hello\.yaml \(spec\.runner\): /);
  });

  test("uses --config-dir and fails without environments", async () => {
    expect(await jojo("validate", "--config-dir", "config/jobs")).toBe(1);
    expect(err).toBe("error: no environments found under envs/\n");
  });
});

describe("diff", () => {
  test("invokes the config-plan Lambda of the environment and prints the plan", async () => {
    expect(await jojo("diff", "--env", "dev")).toBe(0);
    expect(createTransport).toHaveBeenCalledWith({
      local: false,
      functionName: "job-jockey-dev-config-plan",
      env: { HOME: "/home/me", ENV_NAME: "dev" },
    });
    expect(transport.plan).toHaveBeenCalledWith({
      "envs/dev.yaml": ENV("dev"),
      "envs/prd.yaml": ENV("prd"),
      "jobs/hello.yaml": JOB,
    });
    expect(out).toBe("+ job hello\n\nPlan: 1 to create, 0 to update, 0 to delete.\n");
  });

  test("supports Markdown, JSON, --function and --local", async () => {
    await jojo("diff", "--env", "dev", "--format", "markdown", "--function", "custom");
    expect(createTransport).toHaveBeenLastCalledWith(
      expect.objectContaining({ functionName: "custom" }),
    );
    expect(out).toContain("**Plan: 1 to create, 0 to update, 0 to delete**");
    out = "";
    await jojo("diff", "--env", "dev", "--format", "json", "--local");
    expect(createTransport).toHaveBeenLastCalledWith(expect.objectContaining({ local: true }));
    expect(JSON.parse(out)).toEqual(result());
  });

  test("prints errors and exits with 1", async () => {
    transport.plan.mockResolvedValue(
      result({
        ok: false,
        plan: null,
        errors: [{ file: "jobs/hello.yaml", path: "", message: "nope" }],
      }),
    );
    expect(await jojo("diff", "--env", "dev")).toBe(1);
    expect(out).toBe("error: jobs/hello.yaml: nope\n");
    expect(await jojo("diff", "--env", "dev", "--format", "markdown")).toBe(1);
    expect(out).toContain("**1 error**\n\n- `jobs/hello.yaml`: nope\n");
  });

  test("refuses a service that serves another environment", async () => {
    transport.plan.mockResolvedValue(result({ env: "prd" }));
    await expect(jojo("diff", "--env", "dev")).rejects.toThrow(
      'the config service serves "prd", not "dev"',
    );
  });
});

describe("apply", () => {
  test("invokes config-apply with the revision info and prints the outcome", async () => {
    transport.apply.mockResolvedValue(
      result({
        env: "prd",
        mode: "apply",
        revisionId: "rev-1",
        sync: { created: [], updated: [], deleted: [], failed: [] },
      }),
    );
    expect(await jojo("apply", "--env", "prd", "--git-sha", "abc", "--actor", "github:me")).toBe(0);
    expect(out).toContain("Applied as revision rev-1.");
    expect(createTransport).toHaveBeenCalledWith(
      expect.objectContaining({ functionName: "job-jockey-prd-config-apply" }),
    );
    expect(transport.apply).toHaveBeenCalledWith(expect.any(Object), {
      gitSha: "abc",
      actor: "github:me",
    });
  });

  test("requires --git-sha and --actor", async () => {
    expect(await jojo("apply", "--env", "dev", "--git-sha", "abc")).toBe(2);
    expect(err).toContain("apply requires --git-sha and --actor");
    expect(transport.apply).not.toHaveBeenCalled();
  });
});

describe("render", () => {
  test("apply results", () => {
    expect(
      render(
        result({
          mode: "apply",
          revisionId: "rev-1",
          sync: { created: ["a"], updated: [], deleted: ["b"], failed: [] },
        }),
        "text",
      ),
    ).toBe(
      "+ job hello\n\nPlan: 1 to create, 0 to update, 0 to delete.\n\nApplied as revision rev-1.\n\nScheduler: 1 created, 0 updated, 1 deleted, 0 failed.\n",
    );
    const failed = result({
      mode: "apply",
      ok: false,
      plan: { changes: [] },
      sync: {
        created: [],
        updated: [],
        deleted: [],
        failed: [{ name: "a", action: "update", message: "denied" }],
      },
    });
    expect(render(failed, "text")).toBe(
      "No changes.\n\nNothing to apply.\n\nScheduler: 0 created, 0 updated, 0 deleted, 1 failed.\n\nerror: update a: denied\n",
    );
    expect(render(failed, "markdown")).toContain("- update a: denied");
    expect(render(result({ mode: "apply", plan: null }), "text")).toBe(
      "No changes.\n\nNothing to apply.\n",
    );
  });
});

describe("usage", () => {
  test.each([
    [[], "missing command"],
    [["deploy"], 'unknown command "deploy"'],
    [["validate", "extra"], "unexpected arguments: extra"],
    [["diff"], "diff requires --env"],
    [["diff", "--env", "dev", "--format", "html"], 'unknown format "html"'],
    [
      ["diff", "--env", "dev", "--local", "--function", "x"],
      "--local and --function cannot be combined",
    ],
    [["validate", "--nope"], "Unknown option '--nope'"],
    [["validate", "--config-dir", "missing"], "config directory not found: "],
    [["validate", "--config-dir", "config/envs/dev.yaml"], "config directory not found: "],
  ])("%j fails with %s", async (argv, message) => {
    expect(await jojo(...argv)).toBe(2);
    expect(err).toContain(message);
    expect(err).toContain(USAGE);
  });

  test("prints help", async () => {
    expect(await jojo("--help")).toBe(0);
    expect(await jojo("help")).toBe(0);
    expect(out).toBe(USAGE + USAGE);
  });

  test("lets unexpected errors through", async () => {
    transport.plan.mockRejectedValue(new Error("network down"));
    await expect(jojo("diff", "--env", "dev")).rejects.toThrow("network down");
  });
});

test("readConfigDir reads YAML files recursively with / separators", async () => {
  const root = await configDir({
    "envs/dev.yaml": "a",
    "jobs/team/x.yml": "b",
    "README.md": "c",
  });
  expect(await readConfigDir(join(root, "config"))).toEqual({
    "envs/dev.yaml": "a",
    "jobs/team/x.yml": "b",
  });
});
