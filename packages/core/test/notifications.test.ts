import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { Db } from "../src/db/client.ts";
import { executions, notificationDestinations, pipelineRuns } from "../src/db/schema.ts";
import {
  deliverNotification,
  type NotificationDeps,
  type NotificationMessage,
  queueFinishedNotifications,
  queueLongRunningNotifications,
} from "../src/notifications/index.ts";
import { MemoryEventQueue } from "../src/ports/memory.ts";
import { createTestDb } from "../src/testing/db.ts";
import { insertExecution, insertJob } from "./support/executions.ts";
import { insertPipeline, node } from "./support/pipelines.ts";

let db: Db;
let close: () => Promise<void>;
let queue: MemoryEventQueue;
let deps: NotificationDeps;

const NOW = new Date("2026-10-24T03:00:00Z");
const ago = (seconds: number) => new Date(NOW.getTime() - seconds * 1000);
const CONSOLE = "https://jobs.example.com";

beforeEach(async () => {
  ({ db, close } = await createTestDb());
  queue = new MemoryEventQueue();
  deps = { db, queue, consoleUrl: CONSOLE };
  await db.insert(notificationDestinations).values([
    { name: "alerts", type: "slack_webhook", secretName: "job-jockey/slack/alerts" },
    { name: "team", type: "slack_webhook", secretName: "job-jockey/slack/team" },
  ]);
});
afterEach(async () => {
  await close();
});

const sent = () => queue.sent as NotificationMessage[];
const execution = async (id: string) =>
  (await db.select().from(executions).where(eq(executions.id, id)))[0];

describe("finished runs", () => {
  test("queue a message per destination that wants the event, once", async () => {
    const job = await insertJob(db, "ingest", {
      notifications: [
        { on: ["failure", "timeout"], destination: "alerts" },
        { on: ["failure"], destination: "team" },
        { on: ["success"], destination: "team" },
      ],
    });
    const failed = await insertExecution(db, job.id, {
      status: "FAILED",
      startedAt: ago(90),
      finishedAt: ago(0),
      error: { error: "Runtime.HandlerError", cause: "boom <&>\nsecond line" },
      nodeId: "load",
    });
    expect(await queueFinishedNotifications(deps, { now: NOW })).toEqual({ claimed: 1, queued: 2 });
    expect(sent().map((m) => m.destination)).toEqual(["alerts", "team"]);
    expect(sent()[0]).toEqual({
      destination: "alerts",
      secretName: "job-jockey/slack/alerts",
      event: "failure",
      subject: { type: "execution", id: failed.id, name: "ingest" },
      slack: {
        text: [
          ":x: Job *ingest* (pipeline node load) FAILED after 90s",
          ">Runtime.HandlerError: boom &lt;&amp;&gt;\n>second line",
          `<${CONSOLE}/executions/${failed.id}|Open in the console>`,
        ].join("\n"),
      },
      traceparent: expect.stringMatching(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/),
    });
    expect((await execution(failed.id))?.notifiedAt).toEqual(NOW);

    // Already notified: nothing again.
    expect(await queueFinishedNotifications(deps, { now: NOW })).toEqual({ claimed: 0, queued: 0 });
    expect(sent()).toHaveLength(2);
  });

  test("maps statuses to events, and does not notify stops", async () => {
    const job = await insertJob(db, "ingest", {
      notifications: [{ on: ["success", "timeout", "skipped", "failure"], destination: "alerts" }],
    });
    for (const status of ["SUCCEEDED", "TIMED_OUT", "SKIPPED", "ABORTED"] as const) {
      await insertExecution(db, job.id, { status, startedAt: ago(200), finishedAt: ago(0) });
    }
    // Still running: not yet.
    await insertExecution(db, job.id, { status: "RUNNING", startedAt: ago(10) });
    expect(await queueFinishedNotifications(deps, { now: NOW })).toEqual({ claimed: 4, queued: 3 });
    expect(
      sent()
        .map((m) => m.event)
        .sort(),
    ).toEqual(["skipped", "success", "timeout"]);
    expect(sent().find((m) => m.event === "success")?.slack.text).toMatch(
      /^:white_check_mark: Job \*ingest\* SUCCEEDED after 3m\n</,
    );
  });

  test("notify pipeline runs with their pipeline's settings", async () => {
    await insertJob(db, "a");
    const pipeline = await insertPipeline(db, "etl", [node("a")], {
      notifications: [{ on: ["failure"], destination: "alerts" }],
    });
    const [run] = await db
      .insert(pipelineRuns)
      .values({
        pipelineId: pipeline.id,
        trigger: "manual",
        triggeredBy: "user:alice",
        status: "FAILED",
        pipelineSnapshot: {},
        error: { error: "Pipeline.NodeFailed", cause: null },
        startedAt: null,
        finishedAt: ago(0),
      })
      .returning();
    await queueFinishedNotifications(deps, { now: NOW });
    expect(sent()).toEqual([
      expect.objectContaining({
        event: "failure",
        subject: { type: "pipeline_run", id: run?.id, name: "etl" },
        slack: {
          text: `:x: Pipeline *etl* FAILED after 0s\n>Pipeline.NodeFailed\n<${CONSOLE}/pipeline-runs/${run?.id}|Open in the console>`,
        },
      }),
    ]);
  });

  test("skip destinations removed from the config, and release the claim if queueing fails", async () => {
    const job = await insertJob(db, "ingest", {
      notifications: [
        { on: ["failure"], destination: "gone" },
        { on: ["failure"], destination: "alerts" },
      ],
    });
    const failed = await insertExecution(db, job.id, { status: "FAILED", finishedAt: ago(0) });
    queue.failNextSend = new Error("sqs down");
    await expect(queueFinishedNotifications(deps, { now: NOW })).rejects.toThrow("sqs down");
    expect((await execution(failed.id))?.notifiedAt).toBeNull();
    await queueFinishedNotifications(deps, { now: NOW });
    expect(sent().map((m) => m.destination)).toEqual(["alerts"]);
  });
});

describe("long running", () => {
  test("notify each threshold once, when it passes", async () => {
    const job = await insertJob(db, "ingest", {
      notifications: [
        { on: ["long_running"], destination: "alerts", longRunningAfterSeconds: 600 },
        { on: ["failure", "long_running"], destination: "team", longRunningAfterSeconds: 3600 },
      ],
    });
    const running = await insertExecution(db, job.id, { status: "RUNNING", startedAt: ago(700) });
    // Not yet started (queued), and other jobs, are not long running.
    await insertExecution(db, job.id, { status: "RUNNING", startedAt: null });
    const quiet = await insertJob(db, "quiet");
    await insertExecution(db, quiet.id, { status: "RUNNING", startedAt: ago(9999) });

    expect(await queueLongRunningNotifications(deps, { now: NOW })).toEqual({
      claimed: 1,
      queued: 1,
    });
    expect(sent()[0]).toMatchObject({
      destination: "alerts",
      event: "long_running",
      slack: { text: expect.stringMatching(/^:snail: Job \*ingest\* has been running for 12m\n</) },
    });
    expect((await execution(running.id))?.longRunningNotified).toEqual([600]);
    expect(await queueLongRunningNotifications(deps, { now: NOW })).toEqual({
      claimed: 0,
      queued: 0,
    });

    await db
      .update(executions)
      .set({ startedAt: ago(4000) })
      .where(eq(executions.id, running.id));
    await queueLongRunningNotifications(deps, { now: NOW });
    expect(sent().map((m) => m.destination)).toEqual(["alerts", "team"]);
    expect((await execution(running.id))?.longRunningNotified).toEqual([600, 3600]);
  });

  test("covers pipeline runs, and releases the claim if queueing fails", async () => {
    await insertJob(db, "a");
    const pipeline = await insertPipeline(db, "etl", [node("a")], {
      notifications: [{ on: ["long_running"], destination: "alerts", longRunningAfterSeconds: 60 }],
    });
    const [run] = await db
      .insert(pipelineRuns)
      .values({
        pipelineId: pipeline.id,
        trigger: "manual",
        triggeredBy: "user:alice",
        status: "RUNNING",
        pipelineSnapshot: {},
        startedAt: ago(120),
      })
      .returning();
    queue.failNextSend = new Error("sqs down");
    await expect(queueLongRunningNotifications(deps, { now: NOW })).rejects.toThrow("sqs down");
    const read = async () =>
      (
        await db
          .select()
          .from(pipelineRuns)
          .where(eq(pipelineRuns.id, run?.id as string))
      )[0];
    expect((await read())?.longRunningNotified).toEqual([]);
    await queueLongRunningNotifications(deps, { now: NOW });
    expect(sent()).toEqual([
      expect.objectContaining({ subject: { type: "pipeline_run", id: run?.id, name: "etl" } }),
    ]);
  });

  test("sends once when producers sweep at the same time", async () => {
    const job = await insertJob(db, "ingest", {
      notifications: [
        { on: ["failure", "long_running"], destination: "alerts", longRunningAfterSeconds: 60 },
      ],
    });
    await insertExecution(db, job.id, { status: "RUNNING", startedAt: ago(120) });
    await insertExecution(db, job.id, { status: "FAILED", finishedAt: ago(0) });
    await Promise.all([
      queueLongRunningNotifications(deps, { now: NOW }),
      queueLongRunningNotifications(deps, { now: NOW }),
      queueFinishedNotifications(deps, { now: NOW }),
      queueFinishedNotifications(deps, { now: NOW }),
    ]);
    expect(
      sent()
        .map((m) => m.event)
        .sort(),
    ).toEqual(["failure", "long_running"]);
  });
});

describe("deliverNotification", () => {
  const message: NotificationMessage = {
    destination: "alerts",
    secretName: "job-jockey/slack/alerts",
    event: "failure",
    subject: { type: "execution", id: "e1", name: "ingest" },
    slack: { text: "hello" },
  };

  test("posts the Slack payload to the destination's webhook", async () => {
    const fetch = vi.fn(async () => new Response("ok"));
    await deliverNotification(
      { webhookUrl: async (name) => `https://hooks.example.com/${name}`, fetch },
      message,
    );
    expect(fetch).toHaveBeenCalledWith(
      "https://hooks.example.com/job-jockey/slack/alerts",
      expect.objectContaining({
        method: "POST",
        headers: { "content-type": "application/json" },
        body: '{"text":"hello"}',
      }),
    );
  });

  test("fails when Slack does not accept it", async () => {
    const fetch = vi.fn(async () => new Response("invalid_token", { status: 403 }));
    await expect(
      deliverNotification(
        { webhookUrl: async () => "https://hooks.example.com/x", fetch },
        message,
      ),
    ).rejects.toThrow("webhook of alerts answered 403: invalid_token");
  });
});
