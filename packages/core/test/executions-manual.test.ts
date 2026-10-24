import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { auditLogs, executions, idempotencyKeys, jobs } from "../src/db/schema.ts";
import { ExecutionServiceError } from "../src/executions/errors.ts";
import {
  type Actor,
  type ExecutionServiceDeps,
  startManualRun,
  stopExecution,
  stopWorkflow,
} from "../src/executions/manual.ts";
import { recordWorkflowOutcome } from "../src/executions/outcome.ts";
import {
  MemoryLogStore,
  MemoryResourceInspector,
  MemoryWorkflowEngine,
} from "../src/ports/memory.ts";
import { createTestDb } from "../src/testing/db.ts";
import { insertExecution, insertJob } from "./support/executions.ts";

const alice: Actor = { type: "user", id: "sub-alice", name: "google_alice" };
const ci: Actor = { type: "client", id: "ci", name: "ci" };

let deps: ExecutionServiceDeps & { engine: MemoryWorkflowEngine };
let close: () => Promise<void>;

beforeEach(async () => {
  const testDb = await createTestDb();
  close = testDb.close;
  deps = {
    db: testDb.db,
    engine: new MemoryWorkflowEngine(),
    logs: new MemoryLogStore(),
    inspector: new MemoryResourceInspector(),
  };
  await insertJob(deps.db, "ingest", { manualRun: { overridable: ["input"] } });
});
afterEach(async () => {
  await close();
});

const rejection = async (p: Promise<unknown>) => {
  const e = await p.catch((err: unknown) => err);
  expect(e).toBeInstanceOf(ExecutionServiceError);
  const { code, message } = e as ExecutionServiceError;
  return { code, message };
};

describe("startManualRun", () => {
  test("records a pending execution, starts the workflow named after it, and audits", async () => {
    const execution = await startManualRun(deps, {
      jobName: "ingest",
      override: { input: { day: "2026-10-23" } },
      actor: alice,
    });
    expect(execution).toMatchObject({
      job: "ingest",
      trigger: "manual",
      triggeredBy: "user:google_alice",
      status: "PENDING",
      override: { input: { day: "2026-10-23" } },
      schedule: null,
    });
    const workflow = await deps.engine.describe(deps.engine.executionArnFor(execution.id));
    expect(JSON.parse(workflow?.input as string)).toEqual({
      trigger: "manual",
      executionId: execution.id,
    });
    const [row] = await deps.db.select().from(executions);
    expect(row?.sfnExecutionArn).toBe(deps.engine.executionArnFor(execution.id));
    expect(await deps.db.select().from(auditLogs)).toMatchObject([
      {
        actor: "user:google_alice",
        actorType: "user",
        action: "execution.start",
        resourceType: "execution",
        resourceId: execution.id,
        detail: { job: "ingest", override: { input: { day: "2026-10-23" } } },
      },
    ]);
  });

  test("stores no override when there is none", async () => {
    const execution = await startManualRun(deps, { jobName: "ingest", override: {}, actor: ci });
    expect(execution).toMatchObject({ override: null, triggeredBy: "client:ci" });
  });

  test("rejects unknown or deleted jobs, and fields the job does not allow to override", async () => {
    expect(
      await rejection(startManualRun(deps, { jobName: "nope", override: {}, actor: alice })),
    ).toEqual({ code: "not_found", message: 'job "nope" does not exist' });
    expect(
      await rejection(
        startManualRun(deps, { jobName: "ingest", override: { timeoutSeconds: 5 }, actor: alice }),
      ),
    ).toEqual({
      code: "invalid",
      message:
        'job "ingest" does not allow overriding timeoutSeconds (manualRun.overridable: [input])',
    });
    await deps.db.update(jobs).set({ deletedAt: new Date() });
    expect(
      (await rejection(startManualRun(deps, { jobName: "ingest", override: {}, actor: alice })))
        .code,
    ).toBe("not_found");
    expect(await deps.db.select().from(executions)).toEqual([]);
  });

  test("records the failure when the workflow cannot be started", async () => {
    deps.engine.failNextStart = new Error("ThrottlingException");
    expect(
      await rejection(startManualRun(deps, { jobName: "ingest", override: {}, actor: alice })),
    ).toEqual({ code: "unavailable", message: "could not start the job: ThrottlingException" });
    const [row] = await deps.db.select().from(executions);
    expect(row).toMatchObject({
      status: "FAILED",
      error: { error: "Execution.StartFailed", cause: "ThrottlingException" },
    });
    expect(row?.finishedAt).toBeInstanceOf(Date);
  });

  test("reports non-Error start failures", async () => {
    deps.engine.start = () => Promise.reject("boom");
    expect(
      (await rejection(startManualRun(deps, { jobName: "ingest", override: {}, actor: alice })))
        .message,
    ).toBe("could not start the job: boom");
  });
});

describe("Idempotency-Key", () => {
  const request = (override = {}, actor = alice) => ({
    jobName: "ingest",
    override,
    actor,
    idempotencyKey: "key-1",
  });

  test("returns the first execution for the same request instead of running again", async () => {
    const first = await startManualRun(deps, request({ input: { a: 1 } }));
    const again = await startManualRun(deps, request({ input: { a: 1 } }));
    expect(again.id).toBe(first.id);
    expect(deps.engine.executions.size).toBe(1);
    // Keys are per principal.
    const other = await startManualRun(deps, request({ input: { a: 1 } }, ci));
    expect(other.id).not.toBe(first.id);
  });

  test("rejects reusing a key for a different request", async () => {
    await startManualRun(deps, request({ input: { a: 1 } }));
    expect(await rejection(startManualRun(deps, request({ input: { a: 2 } })))).toEqual({
      code: "invalid",
      message: "Idempotency-Key was already used for a different request",
    });
  });

  test("rejects a key whose first request is still in progress", async () => {
    await deps.db.insert(idempotencyKeys).values({
      principal: "user:google_alice",
      key: "key-1",
      // The hash of request() (canonical JSON of the job and override).
      requestHash: createHash("sha256").update('{"job":"ingest","override":{}}').digest("hex"),
      response: { pending: true },
    });
    expect(await rejection(startManualRun(deps, request()))).toEqual({
      code: "conflict",
      message: "a request with this Idempotency-Key is in progress",
    });
  });

  test("frees the key when the run could not start, so the client can retry", async () => {
    deps.engine.failNextStart = new Error("down");
    await rejection(startManualRun(deps, request()));
    expect(await deps.db.select().from(idempotencyKeys)).toEqual([]);
    const retried = await startManualRun(deps, request());
    expect(retried.status).toBe("PENDING");
  });
});

describe("stopExecution", () => {
  test("stops the running workflow and records ABORTED right away", async () => {
    const started = await startManualRun(deps, { jobName: "ingest", override: {}, actor: alice });
    const stopped = await stopExecution(deps, started.id, ci);
    expect(deps.engine.stopped).toEqual([
      { executionArn: deps.engine.executionArnFor(started.id), cause: "stopped by client:ci" },
    ]);
    expect(stopped).toMatchObject({
      status: "ABORTED",
      error: { error: "Execution.ABORTED", cause: "stopped by client:ci" },
    });
    expect((await deps.db.select().from(auditLogs)).map((a) => a.action)).toEqual([
      "execution.start",
      "execution.stop",
    ]);
  });

  test("records who stopped it when the status event got there first without a cause", async () => {
    const started = await startManualRun(deps, { jobName: "ingest", override: {}, actor: alice });
    const arn = deps.engine.executionArnFor(started.id);
    deps.engine.stop = async (executionArn) => {
      const finished = deps.engine.finish(executionArn, "ABORTED");
      // The orchestrator, as MiniStack's event carries no cause.
      await recordWorkflowOutcome(deps.db, finished);
    };
    const result = await stopExecution(deps, started.id, ci);
    expect(result).toMatchObject({
      status: "ABORTED",
      error: { error: "Execution.Stopped", cause: "stopped by client:ci" },
    });
    expect((await deps.engine.describe(arn))?.status).toBe("ABORTED");
  });

  test("records the real outcome when the workflow already finished", async () => {
    const started = await startManualRun(deps, { jobName: "ingest", override: {}, actor: alice });
    deps.engine.finish(deps.engine.executionArnFor(started.id), "SUCCEEDED");
    const result = await stopExecution(deps, started.id, alice);
    expect(deps.engine.stopped).toEqual([]);
    expect(result.status).toBe("SUCCEEDED");
  });

  test("aborts executions that were recorded but never started", async () => {
    const [job] = await deps.db.select().from(jobs);
    const pending = await insertExecution(deps.db, job?.id as string);
    const result = await stopExecution(deps, pending.id, alice);
    expect(result).toMatchObject({
      status: "ABORTED",
      error: { error: "Execution.Stopped", cause: "stopped by user:google_alice" },
    });
  });

  test("rejects unknown and finished executions", async () => {
    const id = crypto.randomUUID();
    expect(await rejection(stopExecution(deps, id, alice))).toEqual({
      code: "not_found",
      message: `execution ${id} does not exist`,
    });
    const [job] = await deps.db.select().from(jobs);
    const done = await insertExecution(deps.db, job?.id as string, { status: "SUCCEEDED" });
    expect(await rejection(stopExecution(deps, done.id, alice))).toEqual({
      code: "conflict",
      message: "execution is already SUCCEEDED",
    });
    expect(
      (await deps.db.select().from(executions).where(eq(executions.id, done.id)))[0]?.status,
    ).toBe("SUCCEEDED");
    // Stopping the workflow of an execution that is gone does nothing.
    await expect(stopWorkflow(deps, crypto.randomUUID(), "cause")).resolves.toBeUndefined();
  });
});
