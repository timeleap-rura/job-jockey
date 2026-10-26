// Traces of executions and pipeline runs (docs/design.md §2.11). Step Functions, EventBridge and
// SQS do not carry W3C Trace Context, so nothing is propagated: trace ids and the ids of the spans
// that others hang under are computed from the ids in the database (and in messages). Any Lambda
// can then add spans to the trace of an execution it only knows the id of.
//
// Only the API of OpenTelemetry is used here; without an SDK (./sdk.ts) every span is a no-op.
import { createHash, randomBytes } from "node:crypto";
import {
  type Attributes,
  type AttributeValue,
  type Context,
  type Link,
  ROOT_CONTEXT,
  type SpanContext,
  SpanKind,
  SpanStatusCode,
  TraceFlags,
  trace,
} from "@opentelemetry/api";

export const tracer = trace.getTracer("job-jockey");

const hex = (uuid: string) => uuid.replaceAll("-", "").toLowerCase();
// Trace ids are in the X-Ray format (docs/design.md §2.11): the first 4 bytes are the epoch second,
// so X-Ray's OTLP endpoint takes them.
const epochSecondHex = (ms: number) =>
  Math.floor(ms / 1000)
    .toString(16)
    .padStart(8, "0")
    .slice(-8);
// A UUIDv7 starts with its creation time in milliseconds; that second replaces the first 4 bytes.
// The other 12 bytes still hold the low 16 bits of the milliseconds, so the id can be recovered.
const traceIdOfUuid = (uuid: string) => {
  const h = hex(uuid);
  return epochSecondHex(Number.parseInt(h.slice(0, 12), 16)) + h.slice(8);
};
const spanIdOf = (...parts: (string | number)[]) =>
  createHash("sha256").update(parts.join(":")).digest("hex").slice(0, 16);

// A node execution belongs to the trace of its pipeline run.
export type TracedExecution = { id: string; pipelineRunId: string | null };

const remote = (traceId: string, spanId: string): SpanContext => ({
  traceId,
  spanId,
  traceFlags: TraceFlags.SAMPLED,
  isRemote: true,
});

export const pipelineRunSpanContext = (runId: string) =>
  remote(traceIdOfUuid(runId), spanIdOf("run", runId));

export const executionSpanContext = (e: TracedExecution) =>
  remote(traceIdOfUuid(e.pipelineRunId ?? e.id), spanIdOf("execution", e.id));

export const attemptSpanContext = (e: TracedExecution, attempt: number) =>
  remote(traceIdOfUuid(e.pipelineRunId ?? e.id), spanIdOf("attempt", e.id, attempt));

export const traceIdOf = (e: TracedExecution) => executionSpanContext(e).traceId;

// W3C traceparent of a span context: what a job receives as the parent of its own spans.
export const traceparentOf = (sc: SpanContext) => `00-${sc.traceId}-${sc.spanId}-01`;

export const parseTraceparent = (value: string | null | undefined): SpanContext | null => {
  const match = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/.exec(value ?? "");
  return match ? remote(match[1] as string, match[2] as string) : null;
};

export const contextUnder = (parent: SpanContext | null): Context =>
  parent ? trace.setSpanContext(ROOT_CONTEXT, parent) : ROOT_CONTEXT;

// Ids for the next span this process starts; consumed by idGenerator. Spans are started
// synchronously, so nothing else can take them in between.
let fixedIds: { traceId?: string; spanId: string } | undefined;

// The SDK's IdGenerator (./sdk.ts): random ids (trace ids in the X-Ray format), except for spans
// whose ids are computed.
export const idGenerator = {
  generateTraceId: () =>
    fixedIds?.traceId ?? epochSecondHex(Date.now()) + randomBytes(12).toString("hex"),
  generateSpanId: () => fixedIds?.spanId ?? randomBytes(8).toString("hex"),
};

export type SpanRecord = {
  name: string;
  // The span is the root of a trace when null.
  parent: SpanContext | null;
  // For spans that others already hang under (execution, pipeline run, attempt).
  self?: SpanContext;
  start: Date;
  end: Date;
  // null and undefined values are left out.
  attributes?: Record<string, AttributeValue | null | undefined>;
  links?: SpanContext[];
  error?: { error: string; cause?: string | null } | null;
};

// Records a span after the fact. Most spans of this system cover what happened between Lambda
// invocations, so their times come from the database rather than from a running clock.
export function recordSpan(record: SpanRecord): void {
  const links: Link[] = (record.links ?? []).map((context) => ({ context }));
  const attributes: Attributes = {};
  for (const [key, value] of Object.entries(record.attributes ?? {})) {
    if (value !== undefined && value !== null) attributes[key] = value;
  }
  const options = { kind: SpanKind.INTERNAL, startTime: record.start, attributes, links };
  const ctx = contextUnder(record.parent);
  fixedIds = record.self
    ? {
        spanId: record.self.spanId,
        ...(record.parent ? {} : { traceId: record.self.traceId }),
      }
    : undefined;
  let span: ReturnType<typeof tracer.startSpan>;
  try {
    span = tracer.startSpan(record.name, options, ctx);
  } finally {
    fixedIds = undefined;
  }
  if (record.error) {
    span.setStatus({
      code: SpanStatusCode.ERROR,
      message: record.error.cause
        ? `${record.error.error}: ${record.error.cause}`.slice(0, 1000)
        : record.error.error,
    });
  }
  span.end(new Date(Math.max(record.start.getTime(), record.end.getTime())));
}

// Links the current span (an API request, a reconciler run) to a span of an execution or a run.
export const linkActiveSpan = (to: SpanContext) => trace.getActiveSpan()?.addLink({ context: to });

export const activeSpanContext = () => trace.getActiveSpan()?.spanContext();

export const ms = (from: Date | null | undefined, to: Date | null | undefined) =>
  from && to ? to.getTime() - from.getTime() : undefined;
