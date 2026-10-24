// The AWS adapters (packages/core/src/adapters/aws) against MiniStack: the only implementations of
// the ports that talk to a cloud, and the ones unit tests replace with in-memory fakes.
import {
  CreateClusterCommand,
  ECSClient,
  RegisterTaskDefinitionCommand,
} from "@aws-sdk/client-ecs";
import { CreateFunctionCommand, LambdaClient } from "@aws-sdk/client-lambda";
import { CreateScheduleGroupCommand, SchedulerClient } from "@aws-sdk/client-scheduler";
import {
  CreateSecretCommand,
  DeleteSecretCommand,
  SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager";
import { AwsResourceInspector, AwsScheduleRegistry, AwsSecretStore } from "@job-scheduler/core/aws";
import { canonicalJson } from "@job-scheduler/core/config";
import type { ScheduleSpec } from "@job-scheduler/core/ports";
import { strToU8, zipSync } from "fflate";
import type { StartedTestContainer } from "testcontainers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ACCOUNT_ID, clientConfig, REGION, startMiniStack } from "../support/ministack.ts";

let container: StartedTestContainer;
let config: ReturnType<typeof clientConfig>;

beforeAll(async () => {
  const started = await startMiniStack();
  container = started.container;
  config = clientConfig(started.endpoint);
});

afterAll(async () => {
  await container?.stop();
});

const roleArn = `arn:aws:iam::${ACCOUNT_ID}:role/test`;

describe("AwsScheduleRegistry", () => {
  const spec = (name: string, overrides: Partial<ScheduleSpec> = {}): ScheduleSpec => ({
    name,
    expression: "cron(0 9 ? * MON-FRI *)",
    timezone: "Asia/Tokyo",
    state: "ENABLED",
    startAt: null,
    endAt: null,
    target: {
      arn: `arn:aws:states:${REGION}:${ACCOUNT_ID}:stateMachine:job-runner`,
      roleArn,
      input: JSON.stringify({ jobId: "j", scheduledAt: "<aws.scheduler.scheduled-time>" }),
      deadLetterArn: `arn:aws:sqs:${REGION}:${ACCOUNT_ID}:dlq`,
      maxRetryAttempts: 3,
      maxEventAgeSeconds: 3600,
    },
    ...overrides,
  });

  it("round-trips schedules so that an unchanged spec compares equal", async () => {
    const client = new SchedulerClient(config);
    await client.send(new CreateScheduleGroupCommand({ Name: "roundtrip" }));
    await client.send(new CreateScheduleGroupCommand({ Name: "other" }));
    const registry = new AwsScheduleRegistry("roundtrip", client);
    const other = new AwsScheduleRegistry("other", client);

    const a = spec("job.a.weekday");
    const b = spec("pipeline.b.window", {
      expression: "rate(5 minutes)",
      timezone: "UTC",
      state: "DISABLED",
      startAt: "2030-01-01T00:00:00.000Z",
      endAt: "2031-01-01T00:00:00.000Z",
      target: { ...spec("x").target, deadLetterArn: null },
    });
    await registry.create(a);
    await registry.create(b);
    await other.create(spec("elsewhere"));

    const listed = await registry.list();
    expect(listed.map((s) => s.name).sort()).toEqual(["job.a.weekday", "pipeline.b.window"]);
    // The sync compares canonical JSON; anything lost or changed in the round trip would make it
    // update every schedule on every run.
    expect(canonicalJson(listed.find((s) => s.name === a.name))).toBe(canonicalJson(a));
    expect(canonicalJson(listed.find((s) => s.name === b.name))).toBe(canonicalJson(b));

    const updated = { ...a, expression: "rate(1 hour)", state: "DISABLED" as const };
    await registry.update(updated);
    expect((await registry.list()).find((s) => s.name === a.name)).toEqual(updated);

    await registry.delete(a.name);
    await registry.delete(a.name); // already gone
    expect((await registry.list()).map((s) => s.name)).toEqual([b.name]);
    expect((await other.list()).map((s) => s.name)).toEqual(["elsewhere"]);
  });

  it("fails to update a schedule that does not exist", async () => {
    const client = new SchedulerClient(config);
    await client.send(new CreateScheduleGroupCommand({ Name: "missing" }));
    await expect(new AwsScheduleRegistry("missing", client).update(spec("nope"))).rejects.toThrow();
  });
});

describe("AwsResourceInspector", () => {
  it("returns the tags of Lambda functions, task definitions and clusters, or null", async () => {
    const lambda = new LambdaClient(config);
    const ecs = new ECSClient(config);
    const fn = await lambda.send(
      new CreateFunctionCommand({
        FunctionName: "tagged",
        Runtime: "nodejs24.x",
        Handler: "index.handler",
        Role: roleArn,
        Code: {
          ZipFile: zipSync({ "index.mjs": strToU8("export const handler = async () => ({});") }),
        },
        Tags: { "job-scheduler:managed": "true", team: "platform" },
      }),
    );
    const td = await ecs.send(
      new RegisterTaskDefinitionCommand({
        family: "etl",
        requiresCompatibilities: ["FARGATE"],
        networkMode: "awsvpc",
        cpu: "256",
        memory: "512",
        containerDefinitions: [{ name: "main", image: "busybox", essential: true }],
        tags: [{ key: "job-scheduler:managed", value: "true" }],
      }),
    );
    const cluster = await ecs.send(new CreateClusterCommand({ clusterName: "jobs" }));

    const inspector = new AwsResourceInspector(lambda, ecs);
    expect(await inspector.getTags(fn.FunctionArn as string)).toEqual({
      "job-scheduler:managed": "true",
      team: "platform",
    });
    expect(
      await inspector.getTags(`arn:aws:lambda:${REGION}:${ACCOUNT_ID}:function:missing`),
    ).toBeNull();
    expect(await inspector.getTags(td.taskDefinition?.taskDefinitionArn as string)).toEqual({
      "job-scheduler:managed": "true",
    });
    expect(
      await inspector.getTags(`arn:aws:ecs:${REGION}:${ACCOUNT_ID}:task-definition/missing:1`),
    ).toBeNull();
    expect(await inspector.getTags(cluster.cluster?.clusterArn as string)).toEqual({});
    expect(
      await inspector.getTags(`arn:aws:ecs:${REGION}:${ACCOUNT_ID}:cluster/missing`),
    ).toBeNull();
    await expect(inspector.getTags(`arn:aws:sqs:${REGION}:${ACCOUNT_ID}:queue`)).rejects.toThrow(
      "unsupported resource",
    );
  });
});

describe("AwsSecretStore", () => {
  it("tells whether a secret exists", async () => {
    const client = new SecretsManagerClient(config);
    await client.send(
      new CreateSecretCommand({ Name: "job-scheduler/slack/alerts", SecretString: "x" }),
    );
    await client.send(
      new CreateSecretCommand({ Name: "job-scheduler/slack/deleted", SecretString: "x" }),
    );
    await client.send(
      new DeleteSecretCommand({ SecretId: "job-scheduler/slack/deleted", RecoveryWindowInDays: 7 }),
    );
    const store = new AwsSecretStore(client);
    expect(await store.exists("job-scheduler/slack/alerts")).toBe(true);
    expect(await store.exists("job-scheduler/slack/missing")).toBe(false);
    expect(await store.exists("job-scheduler/slack/deleted")).toBe(false);
  });
});
