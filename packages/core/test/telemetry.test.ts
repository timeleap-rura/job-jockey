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
  idGenerator,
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

// UUIDv7, created at 2026-10-24T03:00:00.123Z (epoch second 0x6adc1f30).
const EXECUTION = "01a16bd9-d3fb-7abc-8def-0123456789ab";
const RUN = "01a16bd9-d3fb-7c6d-8e9f-0a1b2c3d4e5f";
const EXECUTION_TRACE = "6adc1f30d3fb7abc8def0123456789ab";

const spans = recordedSpans();
beforeEach(() => spans.reset());

const byName = (name: string) => spans.getFinishedSpans().filter((s) => s.name === name);

describe("ids", () => {
  test("an execution alone is a trace of its own, computed from its id in the X-Ray format", () => {
    // The epoch second of the id's time, then the last 12 bytes of the id.
    expect(traceIdOf({ id: EXECUTION, pipelineRunId: null })).toBe(EXECUTION_TRACE);
  });

  test("the id can be recovered from the trace id", () => {
    const traceId = traceIdOf({ id: EXECUTION, pipelineRunId: null });
    const second = Number.parseInt(traceId.slice(0, 8), 16);
    const low16 = Number.parseInt(traceId.slice(8, 12), 16);
    // The only millisecond in that second whose low 16 bits match.
    const ms = Array.from({ length: 1000 }, (_, i) => second * 1000 + i).find(
      (m) => m % 0x10000 === low16,
    );
    expect(ms).toBe(Date.parse("2026-10-24T03:00:00.123Z"));
    const h = (ms as number).toString(16).padStart(12, "0") + traceId.slice(12);
    expect(
      `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`,
    ).toBe(EXECUTION);
  });

  test("random trace ids are in the X-Ray format too", () => {
    const before = Math.floor(Date.now() / 1000);
    const ids = [idGenerator.generateTraceId(), idGenerator.generateTraceId()];
    const after = Math.floor(Date.now() / 1000);
    for (const id of ids) {
      expect(id).toMatch(/^[0-9a-f]{32}$/);
      const second = Number.parseInt(id.slice(0, 8), 16);
      expect(second).toBeGreaterThanOrEqual(before);
      expect(second).toBeLessThanOrEqual(after);
    }
    expect(ids[0]).not.toBe(ids[1]);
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
    expect(value).toMatch(new RegExp(`^00-${EXECUTION_TRACE}-[0-9a-f]{16}-01$`));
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
