import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { Db } from "../src/db/client.ts";
import { ExecutionServiceError } from "../src/executions/errors.ts";
import { getExecutionLogs } from "../src/executions/logs.ts";
import type { Attempt, JobSnapshot } from "../src/executions/model.ts";
import { MemoryLogStore, MemoryResourceInspector } from "../src/ports/memory.ts";
import { createTestDb } from "../src/testing/db.ts";
import { functionArn } from "./support/config.ts";
import {
  CLUSTER,
  ecsJob,
  insertExecution,
  insertJob,
  TASK_DEFINITION,
} from "./support/executions.ts";

let db: Db;
let close: () => Promise<void>;
let logs: MemoryLogStore;
let inspector: MemoryResourceInspector;
const deps = () => ({ db, logs, inspector });

beforeEach(async () => {
  ({ db, close } = await createTestDb());
  logs = new MemoryLogStore();
  inspector = new MemoryResourceInspector();
});
afterEach(async () => {
  await close();
});

const T0 = Date.UTC(2026, 9, 24, 3, 0, 0);
const at = (seconds: number) => new Date(T0 + seconds * 1000);

const lambdaSnapshot: JobSnapshot = {
  jobName: "ingest",
  runner: "lambda",
  target: { functionArn: functionArn("ingest") },
  input: {},
  timeoutSeconds: 60,
  retry: { maxAttempts: 0, intervalSeconds: 1, backoffRate: 1 },
  logGroup: "/aws/lambda/ingest",
};

const attempt = (overrides: Partial<Attempt>): Attempt => ({
  attempt: 1,
  status: "SUCCEEDED",
  startedAt: at(0).toISOString(),
  finishedAt: at(10).toISOString(),
  error: null,
  requestId: null,
  taskArn: null,
  ...overrides,
});

const event = (seconds: number, message: string, stream = "s") => ({
  timestamp: T0 + seconds * 1000,
  message,
  stream,
});

async function lambdaExecution(overrides: Parameters<typeof insertExecution>[2] = {}) {
  const job = await insertJob(db, `job-${crypto.randomUUID().slice(0, 8)}`);
  return insertExecution(db, job.id, {
    status: "SUCCEEDED",
    jobSnapshot: lambdaSnapshot,
    startedAt: at(0),
    finishedAt: at(10),
    ...overrides,
  });
}

const errorOf = async (p: Promise<unknown>) => {
  const e = await p.catch((err: unknown) => err);
  expect(e).toBeInstanceOf(ExecutionServiceError);
  return (e as ExecutionServiceError).message;
};

describe("Lambda jobs", () => {
  test("narrow to the attempts' RequestIds when all of them are known", async () => {
    logs.add(
      "/aws/lambda/ingest",
      event(1, "START RequestId: r1"),
      event(2, "other invocation r9"),
      event(3, "retry r2"),
      event(60, "after the window r1"),
    );
    const execution = await lambdaExecution({
      attempts: [attempt({ requestId: "r1" }), attempt({ attempt: 2, requestId: "r2" })],
    });
    const page = await getExecutionLogs(deps(), execution.id);
    expect(page).toEqual({
      events: [
        { timestamp: T0 + 1000, message: "START RequestId: r1" },
        { timestamp: T0 + 3000, message: "retry r2" },
      ],
      nextToken: null,
      running: false,
    });
    expect(logs.queries[0]).toEqual({
      logGroup: "/aws/lambda/ingest",
      startTime: T0 - 5_000,
      endTime: T0 + 40_000,
      pattern: '?"r1" ?"r2"',
      limit: 500,
    });
  });

  test("fall back to the time window when a RequestId is missing, or while running", async () => {
    logs.add("/aws/lambda/ingest", event(1, "a"), event(2, "b"));
    const finished = await lambdaExecution({ attempts: [attempt({})] });
    expect((await getExecutionLogs(deps(), finished.id)).events).toHaveLength(2);
    expect(logs.queries[0]?.pattern).toBeUndefined();

    const running = await lambdaExecution({
      status: "RUNNING",
      finishedAt: null,
      attempts: [attempt({ requestId: "r1" })],
    });
    const page = await getExecutionLogs(deps(), running.id, { since: T0 + 1500 });
    expect(page).toMatchObject({ running: true, events: [{ message: "b" }] });
    expect(logs.queries[1]).toEqual({
      logGroup: "/aws/lambda/ingest",
      startTime: T0 + 1500,
      limit: 500,
    });
  });

  test("page with a token that keeps the first page's query", async () => {
    logs.add("/aws/lambda/ingest", ...Array.from({ length: 501 }, (_, i) => event(1, `line ${i}`)));
    const execution = await lambdaExecution();
    const first = await getExecutionLogs(deps(), execution.id);
    expect(first.events).toHaveLength(500);
    expect(first.nextToken).toEqual(expect.any(String));
    const second = await getExecutionLogs(deps(), execution.id, {
      nextToken: first.nextToken as string,
    });
    expect(second).toEqual({
      events: [{ timestamp: T0 + 1000, message: "line 500" }],
      nextToken: null,
      running: false,
    });
    expect(logs.queries[1]).toMatchObject({
      nextToken: "500",
      startTime: T0 - 5000,
      endTime: T0 + 40_000,
    });
  });

  test("skip empty pages, up to a few per request", async () => {
    const execution = await lambdaExecution();
    let calls = 0;
    logs.filter = async (q) => {
      calls++;
      return calls < 3
        ? { events: [], nextToken: `n${calls}` }
        : { events: [event(1, "found")], nextToken: q.nextToken === "n2" ? null : "more" };
    };
    expect((await getExecutionLogs(deps(), execution.id)).events).toEqual([
      { timestamp: T0 + 1000, message: "found" },
    ]);
    calls = -10;
    const empty = await getExecutionLogs(deps(), execution.id);
    expect(empty.events).toEqual([]);
    expect(empty.nextToken).toEqual(expect.any(String));
  });

  test("reject tokens that are invalid or reach outside the execution", async () => {
    const execution = await lambdaExecution();
    const token = (o: object) =>
      Buffer.from(JSON.stringify({ t: "0", ...o })).toString("base64url");
    const read = (nextToken: string) => getExecutionLogs(deps(), execution.id, { nextToken });

    expect(await errorOf(read("!!"))).toBe("invalid nextToken");
    expect(await errorOf(read(token({ startTime: "x" })))).toBe("invalid nextToken");
    const outside = "nextToken does not belong to this execution";
    expect(await errorOf(read(token({ startTime: 0, endTime: T0 })))).toBe(outside);
    expect(await errorOf(read(token({ startTime: T0 })))).toBe(outside);
    expect(await errorOf(read(token({ startTime: T0, endTime: T0 + 999_999 })))).toBe(outside);
    // Narrower is fine, and the log group always comes from the execution.
    await read(token({ startTime: T0, endTime: T0 + 1000, pattern: '"x"', streams: ["s"] }));
    expect(logs.queries.at(-1)).toMatchObject({
      logGroup: "/aws/lambda/ingest",
      pattern: '"x"',
      streams: ["s"],
    });
  });
});

describe("ECS jobs", () => {
  const ecsSnapshot = (logGroup: string | null): JobSnapshot => ({
    ...lambdaSnapshot,
    runner: "ecs",
    target: {
      clusterArn: CLUSTER,
      taskDefinitionArn: TASK_DEFINITION,
      containerName: "app",
      subnets: ["subnet-0a"],
      securityGroups: ["sg-0a"],
      assignPublicIp: false,
    },
    logGroup,
  });
  const task = (id: string) => `arn:aws:ecs:ap-northeast-1:123456789012:task/jobs/${id}`;

  async function ecsExecution(overrides: Parameters<typeof insertExecution>[2] = {}) {
    const job = await insertJob(db, "batch", ecsJob());
    return insertExecution(db, job.id, {
      status: "FAILED",
      jobSnapshot: ecsSnapshot(null),
      startedAt: at(0),
      finishedAt: at(10),
      ...overrides,
    });
  }

  test("read the awslogs streams of the execution's tasks", async () => {
    inspector.logConfigs.set(`${TASK_DEFINITION}#app`, {
      logGroup: "/ecs/batch",
      streamPrefix: "job",
    });
    logs.add(
      "/ecs/batch",
      event(1, "first try", "job/app/t1"),
      event(2, "other task", "job/app/zz"),
    );
    const execution = await ecsExecution({ attempts: [attempt({ taskArn: task("t1") })] });
    expect((await getExecutionLogs(deps(), execution.id)).events).toEqual([
      { timestamp: T0 + 1000, message: "first try" },
    ]);
    expect(logs.queries[0]).toMatchObject({ logGroup: "/ecs/batch", streams: ["job/app/t1"] });
  });

  test("find running tasks by startedBy, and use the job's log group when set", async () => {
    inspector.logConfigs.set(`${TASK_DEFINITION}#app`, {
      logGroup: "/ecs/batch",
      streamPrefix: "job",
    });
    const execution = await ecsExecution({
      status: "RUNNING",
      finishedAt: null,
      jobSnapshot: ecsSnapshot("/custom"),
      attempts: [attempt({ taskArn: task("t1") })],
    });
    inspector.tasks.set(`${CLUSTER}#${execution.id}`, [task("t1"), task("t2")]);
    await getExecutionLogs(deps(), execution.id);
    expect(logs.queries[0]).toEqual({
      logGroup: "/custom",
      streams: ["job/app/t1", "job/app/t2"],
      startTime: T0 - 5000,
      limit: 500,
    });
  });

  test("reject tokens for streams of other tasks", async () => {
    inspector.logConfigs.set(`${TASK_DEFINITION}#app`, {
      logGroup: "/ecs/batch",
      streamPrefix: "job",
    });
    const execution = await ecsExecution({ attempts: [attempt({ taskArn: task("t1") })] });
    const token = (streams?: string[]) =>
      Buffer.from(JSON.stringify({ t: "0", startTime: T0, endTime: T0 + 1000, streams })).toString(
        "base64url",
      );
    const read = (nextToken: string) => getExecutionLogs(deps(), execution.id, { nextToken });
    const outside = "nextToken does not belong to this execution";
    expect(await errorOf(read(token(["job/app/t1", "job/app/other"])))).toBe(outside);
    expect(await errorOf(read(token()))).toBe(outside);
    await read(token(["job/app/t1"]));
    expect(logs.queries.at(-1)).toMatchObject({ streams: ["job/app/t1"], nextToken: "0" });
  });

  test("return nothing before any task exists, and fail without awslogs", async () => {
    const execution = await ecsExecution();
    expect(await errorOf(getExecutionLogs(deps(), execution.id))).toBe(
      `container "app" of ${TASK_DEFINITION} does not use the awslogs log driver`,
    );
    inspector.logConfigs.set(`${TASK_DEFINITION}#app`, {
      logGroup: "/ecs/batch",
      streamPrefix: "job",
    });
    expect(await getExecutionLogs(deps(), execution.id)).toEqual({
      events: [],
      nextToken: null,
      running: false,
    });
    expect(logs.queries).toEqual([]);
  });
});

test("executions that have not run have no logs; unknown ones are not found", async () => {
  const job = await insertJob(db, "ingest");
  const pending = await insertExecution(db, job.id);
  expect(await getExecutionLogs(deps(), pending.id)).toEqual({
    events: [],
    nextToken: null,
    running: true,
  });
  const id = crypto.randomUUID();
  expect(await errorOf(getExecutionLogs(deps(), id))).toBe(`execution ${id} does not exist`);
});
