import { expect, test } from "vitest";
import { checkResources, MANAGED_TAG } from "../src/config/check.ts";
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
    secretName: `job-scheduler/slack/${s}`,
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
  const secrets = new MemorySecretStore().add("job-scheduler/slack/alerts");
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
      message: 'secret "job-scheduler/slack/alerts" does not exist',
    },
  ]);
});

test("limits concurrent lookups", async () => {
  let active = 0;
  let peak = 0;
  const inspector = {
    ...new MemoryResourceInspector(),
    getContainerLogConfig: async () => null,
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
