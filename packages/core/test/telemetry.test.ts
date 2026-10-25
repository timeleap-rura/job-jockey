import { SpanStatusCode, TraceFlags } from "@opentelemetry/api";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { Db } from "../src/db/client.ts";
import { finishAttempt } from "../src/executions/attempts.ts";
import { prepareRun } from "../src/executions/prepare.ts";
import { queueFinishedNotifications } from "../src/notifications/index.ts";
import { MemoryEventQueue } from "../src/ports/memory.ts";
import {
  attemptSpanContext,
  executionSpanContext,
  linkActiveSpan,
  parseTraceparent,
  pipelineRunSpanContext,
  recordSpan,
  traceIdOf,
  traceparentOf,
  tracer,
} from "../src/telemetry/spans.ts";
import { recordedSpans } from "../src/telemetry/testing.ts";
import { createTestDb } from "../src/testing/db.ts";
import { insertExecution, insertJob, sfnArn } from "./support/executions.ts";

const EXECUTION = "0f8b6c1e-3d2a-4b5c-9e7f-1a2b3c4d5e6f";
const RUN = "7c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f";

const spans = recordedSpans();
beforeEach(() => spans.reset());

const byName = (name: string) => spans.getFinishedSpans().filter((s) => s.name === name);

describe("ids", () => {
  test("an execution alone is a trace of its own, named by its id", () => {
    expect(traceIdOf({ id: EXECUTION, pipelineRunId: null })).toBe(
      "0f8b6c1e3d2a4b5c9e7f1a2b3c4d5e6f",
    );
  });

  test("a node execution is in the trace of its pipeline run", () => {
    const node = executionSpanContext({ id: EXECUTION, pipelineRunId: RUN });
    expect(node.traceId).toBe(pipelineRunSpanContext(RUN).traceId);
    expect(node.spanId).toBe(executionSpanContext({ id: EXECUTION, pipelineRunId: null }).spanId);
  });

  test("span ids are the same wherever they are computed, and differ per subject", () => {
    const e = { id: EXECUTION, pipelineRunId: null };
    const ids = [
      executionSpanContext(e).spanId,
      attemptSpanContext(e, 1).spanId,
      attemptSpanContext(e, 2).spanId,
      pipelineRunSpanContext(EXECUTION).spanId,
    ];
    expect(new Set(ids).size).toBe(4);
    expect(ids.every((id) => /^[0-9a-f]{16}$/.test(id))).toBe(true);
    expect(attemptSpanContext(e, 2).spanId).toBe(attemptSpanContext(e, 2).spanId);
  });

  test("traceparent round-trips, and malformed ones are ignored", () => {
    const sc = attemptSpanContext({ id: EXECUTION, pipelineRunId: null }, 1);
    const value = traceparentOf(sc);
    expect(value).toMatch(/^00-0f8b6c1e3d2a4b5c9e7f1a2b3c4d5e6f-[0-9a-f]{16}-01$/);
    expect(parseTraceparent(value)).toEqual({ ...sc, traceFlags: TraceFlags.SAMPLED });
    expect(parseTraceparent("garbage")).toBeNull();
    expect(parseTraceparent(undefined)).toBeNull();
  });
});

describe("recordSpan", () => {
  const start = new Date("2026-10-24T03:00:00Z");
  const end = new Date("2026-10-24T03:00:05Z");

  test("gives a root span the computed trace and span ids", () => {
    const self = executionSpanContext({ id: EXECUTION, pipelineRunId: null });
    recordSpan({ name: "execution", parent: null, self, start, end });
    const [span] = byName("execution");
    expect(span?.spanContext()).toMatchObject({ traceId: self.traceId, spanId: self.spanId });
    expect(span?.parentSpanContext).toBeUndefined();
  });

  test("hangs a span under a computed parent, leaving out empty attributes", () => {
    const parent = pipelineRunSpanContext(RUN);
    const self = executionSpanContext({ id: EXECUTION, pipelineRunId: RUN });
    recordSpan({
      name: "execution",
      parent,
      self,
      start,
      end,
      attributes: { "jobjockey.job": "ingest", "jobjockey.node": null, "jobjockey.n": undefined },
      error: { error: "Runtime.HandlerError", cause: "boom" },
    });
    const [span] = byName("execution");
    expect(span?.spanContext().spanId).toBe(self.spanId);
    expect(span?.parentSpanContext?.spanId).toBe(parent.spanId);
    expect(span?.attributes).toEqual({ "jobjockey.job": "ingest" });
    expect(span?.status).toEqual({
      code: SpanStatusCode.ERROR,
      message: "Runtime.HandlerError: boom",
    });
  });

  test("never ends before it starts, and takes random ids otherwise", () => {
    recordSpan({ name: "a", parent: null, start: end, end: start, error: { error: "X" } });
    recordSpan({ name: "a", parent: null, start, end });
    const [first, second] = byName("a");
    expect(first?.endTime).toEqual(first?.startTime);
    expect(first?.status.message).toBe("X");
    expect(first?.spanContext().traceId).not.toBe(second?.spanContext().traceId);
  });

  test("links the active span to a subject", () => {
    const to = executionSpanContext({ id: EXECUTION, pipelineRunId: null });
    tracer.startActiveSpan("request", (span) => {
      linkActiveSpan(to);
      span.end();
    });
    expect(byName("request")[0]?.links.map((l) => l.context.spanId)).toEqual([to.spanId]);
  });
});

describe("spans of an execution", () => {
  let db: Db;
  let close: () => Promise<void>;
  beforeEach(async () => {
    ({ db, close } = await createTestDb());
  });
  afterEach(async () => {
    await close();
  });

  test("prepare, attempt and execution spans form one trace with the job's parent", async () => {
    const job = await insertJob(db, "ingest");
    const pending = await insertExecution(db, job.id);
    const state = await prepareRun(db, {
      executionArn: sfnArn(pending.id),
      input: { trigger: "manual", executionId: pending.id },
    });
    await finishAttempt(db, {
      ...state,
      timing: { attemptStartedAt: new Date().toISOString() },
      failure: { Error: "Runtime.HandlerError", Cause: "boom" },
    });
    await queueFinishedNotifications({
      db,
      queue: new MemoryEventQueue(),
      consoleUrl: "http://console",
    });

    const execution = executionSpanContext({ id: pending.id, pipelineRunId: null });
    const [prepare] = byName("prepare");
    const [attempt] = byName("attempt");
    const [root] = byName("execution");
    expect(prepare?.parentSpanContext?.spanId).toBe(execution.spanId);
    expect(prepare?.attributes["jobjockey.action"]).toBe("run");
    expect(attempt?.parentSpanContext?.spanId).toBe(execution.spanId);
    expect(attempt?.attributes["jobjockey.outcome"]).toBe("FAILED");
    // The job got the attempt's span as its parent.
    expect(state.lambda?.payload.context.traceparent).toBe(
      traceparentOf(attempt?.spanContext() as never),
    );
    expect(root?.spanContext()).toMatchObject({
      traceId: execution.traceId,
      spanId: execution.spanId,
    });
    expect(root?.parentSpanContext).toBeUndefined();
    expect(root?.attributes).toMatchObject({
      "jobjockey.execution.id": pending.id,
      "jobjockey.job": "ingest",
      "jobjockey.status": "FAILED",
      "jobjockey.attempts": 1,
    });
    expect(root?.status.code).toBe(SpanStatusCode.ERROR);
  });
});
