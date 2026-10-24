import { describe, expect, test } from "vitest";
import {
  checkResources,
  JOB_ROLE_PATH,
  MANAGED_TAG,
  SYSTEM_ROLE_PATH,
} from "../src/config/check.ts";
import type { DesiredJob, DesiredState } from "../src/config/model.ts";
import { MemoryResourceInspector, MemorySecretStore } from "../src/ports/memory.ts";
import { ACCOUNT, functionArn, REGION } from "./support/config.ts";

const managed = { [MANAGED_TAG]: "true" };
const cluster = `arn:aws:ecs:${REGION}:${ACCOUNT}:cluster/jobs`;
const taskDefinition = `arn:aws:ecs:${REGION}:${ACCOUNT}:task-definition/etl:1`;

const lambdaJob = (name: string, arn = functionArn(name)) =>
  ({ name, runner: "lambda", target: { functionArn: arn } }) as DesiredJob;
const ecsJob = (name: string) =>
  ({
    name,
    runner: "ecs",
    target: { clusterArn: cluster, taskDefinitionArn: taskDefinition },
  }) as DesiredJob;

const state = (jobs: DesiredJob[], secrets: string[] = []): DesiredState => ({
  env: "dev",
  jobs,
  pipelines: [],
  destinations: secrets.map((s) => ({
    name: s,
    type: "slack_webhook",
    secretName: `job-jockey/slack/${s}`,
    channelLabel: null,
  })),
});

const deps = (inspector: MemoryResourceInspector, secrets = new MemorySecretStore()) => ({
  inspector,
  secrets,
  accountId: ACCOUNT,
  region: REGION,
});

test("passes when every target exists, is managed and every secret exists", async () => {
  const inspector = new MemoryResourceInspector()
    .add(functionArn("a"), managed)
    .add(taskDefinition, managed)
    .add(cluster);
  const secrets = new MemorySecretStore().add("job-jockey/slack/alerts");
  expect(
    await checkResources(
      state([lambdaJob("a"), ecsJob("b")], ["alerts"]),
      deps(inspector, secrets),
    ),
  ).toEqual([]);
});

test("reports missing, unmanaged and foreign targets and missing secrets", async () => {
  const inspector = new MemoryResourceInspector()
    .add(functionArn("unmanaged"), { [MANAGED_TAG]: "false" })
    .add(taskDefinition, managed);
  const errors = await checkResources(
    state(
      [
        lambdaJob("missing"),
        lambdaJob("unmanaged"),
        lambdaJob("foreign", `arn:aws:lambda:${REGION}:999999999999:function:foreign`),
        lambdaJob("other-region", `arn:aws:lambda:us-east-1:${ACCOUNT}:function:x`),
        ecsJob("ecs"),
      ],
      ["alerts"],
    ),
    deps(inspector),
  );
  expect(errors).toEqual([
    {
      file: "jobs/missing.yaml",
      path: "spec.target.functionArn",
      message: `${functionArn("missing")} does not exist`,
    },
    {
      file: "jobs/unmanaged.yaml",
      path: "spec.target.functionArn",
      message: `${functionArn("unmanaged")} must have the tag ${MANAGED_TAG}=true`,
    },
    {
      file: "jobs/foreign.yaml",
      path: "spec.target.functionArn",
      message: `must be in account ${ACCOUNT} and region ${REGION}`,
    },
    {
      file: "jobs/other-region.yaml",
      path: "spec.target.functionArn",
      message: `must be in account ${ACCOUNT} and region ${REGION}`,
    },
    // Clusters only need to exist.
    { file: "jobs/ecs.yaml", path: "spec.target.clusterArn", message: `${cluster} does not exist` },
    {
      file: "notifications/alerts.yaml",
      path: "spec.slack.webhookSecret",
      message: 'secret "job-jockey/slack/alerts" does not exist',
    },
  ]);
});

describe("roles of ECS task definitions", () => {
  const role = (path: string, account = ACCOUNT) => `arn:aws:iam::${account}:role${path}`;
  const check = async (taskRoleArn: string | null, executionRoleArn: string | null = null) => {
    const inspector = new MemoryResourceInspector().add(taskDefinition, managed).add(cluster);
    inspector.taskRoles.set(taskDefinition, { taskRoleArn, executionRoleArn });
    return checkResources(state([ecsJob("etl")]), deps(inspector));
  };
  const error = (message: string) => [
    {
      file: "jobs/etl.yaml",
      path: "spec.target.taskDefinitionArn",
      message: `${taskDefinition}: ${message}`,
    },
  ];

  test("accepts roles under /job-jockey/, at any depth, and task definitions without roles", async () => {
    expect(
      await check(role("/job-jockey/etl-task"), role("/job-jockey/teams/data/etl-exec")),
    ).toEqual([]);
    expect(await check(null, null)).toEqual([]);
  });

  test("rejects roles outside /job-jockey/", async () => {
    expect(await check(role("/etl-task"))).toEqual(
      error(`task role ${role("/etl-task")} must be under the IAM path ${JOB_ROLE_PATH}`),
    );
    // A path that only starts with the same letters.
    expect(await check(role("/job-jockey-other/etl"))).toEqual(
      error(
        `task role ${role("/job-jockey-other/etl")} must be under the IAM path ${JOB_ROLE_PATH}`,
      ),
    );
    // A role named "job-jockey" at the root has the path "/".
    expect(await check(role("/job-jockey"))).toEqual(
      error(`task role ${role("/job-jockey")} must be under the IAM path ${JOB_ROLE_PATH}`),
    );
    // Task definitions may give a role name, which is a role at the root.
    expect(await check("etl-task")).toEqual(
      error(`task role etl-task must be under the IAM path ${JOB_ROLE_PATH}`),
    );
  });

  test("rejects this system's own roles", async () => {
    const system = role("/job-jockey/system/job-jockey-dev-job-runner");
    expect(await check(null, system)).toEqual(
      error(
        `execution role ${system} is one of job-jockey's own roles (${SYSTEM_ROLE_PATH}) and cannot be used by jobs`,
      ),
    );
  });

  test("rejects roles of other accounts and ARNs that are not roles", async () => {
    const foreign = role("/job-jockey/etl", "999999999999");
    const user = `arn:aws:iam::${ACCOUNT}:user/job-jockey/etl`;
    expect(await check(foreign, user)).toEqual(
      error(
        `task role ${foreign} must be a role of account ${ACCOUNT}; execution role ${user} must be a role of account ${ACCOUNT}`,
      ),
    );
  });

  test("reports a task definition that disappears between the checks", async () => {
    const inspector = new MemoryResourceInspector().add(taskDefinition, managed).add(cluster);
    inspector.getTaskRoles = async () => null;
    expect(await checkResources(state([ecsJob("etl")]), deps(inspector))).toEqual([
      {
        file: "jobs/etl.yaml",
        path: "spec.target.taskDefinitionArn",
        message: `${taskDefinition} does not exist`,
      },
    ]);
  });

  test("does not look at the roles of task definitions that fail the other checks", async () => {
    const inspector = new MemoryResourceInspector().add(taskDefinition).add(cluster);
    inspector.taskRoles.set(taskDefinition, { taskRoleArn: role("/etl"), executionRoleArn: null });
    expect(await checkResources(state([ecsJob("etl")]), deps(inspector))).toEqual([
      {
        file: "jobs/etl.yaml",
        path: "spec.target.taskDefinitionArn",
        message: `${taskDefinition} must have the tag ${MANAGED_TAG}=true`,
      },
    ]);
  });
});

test("limits concurrent lookups", async () => {
  let active = 0;
  let peak = 0;
  const inspector = {
    ...new MemoryResourceInspector(),
    getContainerLogConfig: async () => null,
    getTaskRoles: async () => ({ taskRoleArn: null, executionRoleArn: null }),
    listTasksStartedBy: async () => [],
    async getTags() {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 5));
      active--;
      return managed;
    },
  };
  const jobs = Array.from({ length: 20 }, (_, i) => lambdaJob(`j${i}`));
  const errors = await checkResources(state(jobs), {
    ...deps(new MemoryResourceInspector()),
    inspector,
  });
  expect(errors).toEqual([]);
  expect(peak).toBe(5);
});
