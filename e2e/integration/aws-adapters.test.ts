// The AWS adapters (packages/core/src/adapters/aws) against MiniStack: the only implementations of
// the ports that talk to a cloud, and the ones unit tests replace with in-memory fakes.

import {
  CloudWatchLogsClient,
  CreateLogGroupCommand,
  CreateLogStreamCommand,
  PutLogEventsCommand,
} from "@aws-sdk/client-cloudwatch-logs";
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
import { CreateStateMachineCommand, SFNClient } from "@aws-sdk/client-sfn";
import { CreateQueueCommand, ReceiveMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import {
  AwsEventQueue,
  AwsLogStore,
  AwsResourceInspector,
  AwsScheduleRegistry,
  AwsSecretStore,
  AwsWorkflowEngine,
} from "@job-jockey/core/aws";
import { canonicalJson } from "@job-jockey/core/config";
import type { ScheduleSpec } from "@job-jockey/core/ports";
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
    description: null,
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
      description: "Runs in a window",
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
        Tags: { "job-jockey:managed": "true", team: "platform" },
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
        tags: [{ key: "job-jockey:managed", value: "true" }],
      }),
    );
    const cluster = await ecs.send(new CreateClusterCommand({ clusterName: "jobs" }));

    const inspector = new AwsResourceInspector(lambda, ecs);
    expect(await inspector.getTags(fn.FunctionArn as string)).toEqual({
      "job-jockey:managed": "true",
      team: "platform",
    });
    expect(
      await inspector.getTags(`arn:aws:lambda:${REGION}:${ACCOUNT_ID}:function:missing`),
    ).toBeNull();
    expect(await inspector.getTags(td.taskDefinition?.taskDefinitionArn as string)).toEqual({
      "job-jockey:managed": "true",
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

  it("finds the awslogs settings of a container, and tasks by group", async () => {
    const ecs = new ECSClient(config);
    const td = await ecs.send(
      new RegisterTaskDefinitionCommand({
        family: "logged",
        requiresCompatibilities: ["FARGATE"],
        networkMode: "awsvpc",
        cpu: "256",
        memory: "512",
        containerDefinitions: [
          {
            name: "app",
            image: "busybox",
            logConfiguration: {
              logDriver: "awslogs",
              options: {
                "awslogs-group": "/ecs/logged",
                "awslogs-region": REGION,
                "awslogs-stream-prefix": "job",
              },
            },
          },
          { name: "sidecar", image: "busybox" },
        ],
      }),
    );
    const cluster = await ecs.send(new CreateClusterCommand({ clusterName: "logged" }));
    const inspector = new AwsResourceInspector(new LambdaClient(config), ecs);
    const arn = td.taskDefinition?.taskDefinitionArn as string;
    expect(await inspector.getContainerLogConfig(arn, "app")).toEqual({
      logGroup: "/ecs/logged",
      streamPrefix: "job",
    });
    expect(await inspector.getContainerLogConfig(arn, "sidecar")).toBeNull();
    expect(await inspector.getContainerLogConfig(arn, "missing")).toBeNull();
    expect(await inspector.getTaskRoles(arn)).toEqual({
      taskRoleArn: null,
      executionRoleArn: null,
    });
    // Running tasks needs Docker in MiniStack (docs/design.md §2.9), so there are none to find.
    expect(
      await inspector.listTasksInGroup(
        cluster.cluster?.clusterArn as string,
        arn,
        "job-jockey:execution-1",
      ),
    ).toEqual([]);
  });

  it("returns the roles a task definition passes to its tasks, or null", async () => {
    const ecs = new ECSClient(config);
    const taskRoleArn = `arn:aws:iam::${ACCOUNT_ID}:role/job-jockey/etl-task`;
    const td = await ecs.send(
      new RegisterTaskDefinitionCommand({
        family: "with-roles",
        requiresCompatibilities: ["FARGATE"],
        networkMode: "awsvpc",
        cpu: "256",
        memory: "512",
        taskRoleArn,
        executionRoleArn: "etl-exec",
        containerDefinitions: [{ name: "main", image: "busybox", essential: true }],
      }),
    );
    const inspector = new AwsResourceInspector(new LambdaClient(config), ecs);
    expect(await inspector.getTaskRoles(td.taskDefinition?.taskDefinitionArn as string)).toEqual({
      taskRoleArn,
      executionRoleArn: "etl-exec",
    });
    expect(
      await inspector.getTaskRoles(`arn:aws:ecs:${REGION}:${ACCOUNT_ID}:task-definition/missing:1`),
    ).toBeNull();
  });
});

describe("AwsWorkflowEngine", () => {
  it("starts, describes and stops executions of its state machine", async () => {
    const sfn = new SFNClient(config);
    const { stateMachineArn } = await sfn.send(
      new CreateStateMachineCommand({
        name: "engine-test",
        roleArn,
        definition: JSON.stringify({
          StartAt: "Wait",
          States: { Wait: { Type: "Wait", Seconds: 30, End: true } },
        }),
      }),
    );
    const engine = new AwsWorkflowEngine(stateMachineArn as string, sfn);
    const arn = await engine.start("run-1", { trigger: "manual", executionId: "x" });
    expect(arn).toBe(engine.executionArnFor("run-1"));
    expect(await engine.describe(arn)).toMatchObject({
      executionArn: arn,
      status: "RUNNING",
      input: JSON.stringify({ trigger: "manual", executionId: "x" }),
      stopDate: null,
    });
    await engine.stop(arn, "stopped by test");
    const stopped = await engine.describe(arn);
    expect(stopped?.status).toBe("ABORTED");
    expect(stopped?.stopDate).toBeInstanceOf(Date);
    expect(await engine.describe(engine.executionArnFor("missing"))).toBeNull();
  });
});

describe("AwsLogStore", () => {
  it("filters events by time, stream and pattern, and reads a missing group as empty", async () => {
    const logs = new CloudWatchLogsClient(config);
    await logs.send(new CreateLogGroupCommand({ logGroupName: "/aws/lambda/logged" }));
    const t0 = Date.now() - 60_000;
    for (const [stream, events] of [
      [
        "s1",
        [
          { timestamp: t0, message: "START RequestId: r1" },
          { timestamp: t0 + 2, message: "r1 done" },
        ],
      ],
      ["s2", [{ timestamp: t0 + 1, message: "START RequestId: r2" }]],
    ] as const) {
      await logs.send(
        new CreateLogStreamCommand({ logGroupName: "/aws/lambda/logged", logStreamName: stream }),
      );
      await logs.send(
        new PutLogEventsCommand({
          logGroupName: "/aws/lambda/logged",
          logStreamName: stream,
          logEvents: [...events],
        }),
      );
    }
    const store = new AwsLogStore(logs);
    const all = await store.filter({ logGroup: "/aws/lambda/logged", startTime: t0, limit: 100 });
    expect(all.events.map((e) => e.message)).toEqual([
      "START RequestId: r1",
      "START RequestId: r2",
      "r1 done",
    ]);
    expect(all.events[0]?.stream).toBe("s1");
    const narrowed = await store.filter({
      logGroup: "/aws/lambda/logged",
      streams: ["s2"],
      startTime: t0,
      endTime: t0 + 10,
      limit: 100,
    });
    expect(narrowed.events.map((e) => e.message)).toEqual(["START RequestId: r2"]);
    // A single term: MiniStack does not support `?term` (any of), which the log lookup only uses
    // with RequestIds, and MiniStack provides none (docs/design.md §2.9).
    const matched = await store.filter({
      logGroup: "/aws/lambda/logged",
      pattern: '"r1"',
      startTime: t0,
      limit: 100,
    });
    expect(matched.events.map((e) => e.message)).toEqual(["START RequestId: r1", "r1 done"]);
    expect(await store.filter({ logGroup: "/missing", startTime: 0, limit: 1 })).toEqual({
      events: [],
      nextToken: null,
    });
  });
});

describe("AwsSecretStore", () => {
  it("tells whether a secret exists", async () => {
    const client = new SecretsManagerClient(config);
    await client.send(
      new CreateSecretCommand({ Name: "job-jockey/slack/alerts", SecretString: "x" }),
    );
    await client.send(
      new CreateSecretCommand({ Name: "job-jockey/slack/deleted", SecretString: "x" }),
    );
    await client.send(
      new DeleteSecretCommand({ SecretId: "job-jockey/slack/deleted", RecoveryWindowInDays: 7 }),
    );
    const store = new AwsSecretStore(client);
    expect(await store.exists("job-jockey/slack/alerts")).toBe(true);
    expect(await store.exists("job-jockey/slack/missing")).toBe(false);
    expect(await store.exists("job-jockey/slack/deleted")).toBe(false);
    expect(await store.get("job-jockey/slack/alerts")).toBe("x");
    await expect(store.get("job-jockey/slack/missing")).rejects.toThrow();
  });
});

describe("AwsEventQueue", () => {
  it("sends messages in batches of ten", async () => {
    const sqs = new SQSClient(config);
    const { QueueUrl } = await sqs.send(new CreateQueueCommand({ QueueName: "events" }));
    const queue = new AwsEventQueue(QueueUrl as string, sqs);
    await queue.send(Array.from({ length: 12 }, (_, n) => ({ n })));
    const received: unknown[] = [];
    for (let i = 0; i < 10 && received.length < 12; i++) {
      const out = await sqs.send(
        new ReceiveMessageCommand({ QueueUrl, MaxNumberOfMessages: 10, WaitTimeSeconds: 1 }),
      );
      received.push(...(out.Messages ?? []).map((m) => JSON.parse(m.Body as string)));
    }
    expect(received.map((m) => (m as { n: number }).n).sort((a, b) => a - b)).toEqual(
      Array.from({ length: 12 }, (_, n) => n),
    );
    await expect(new AwsEventQueue(`${QueueUrl}-missing`, sqs).send([{ n: 1 }])).rejects.toThrow();
  });
});
