// The OpenTelemetry SDK for the Lambdas and the local API (docs/design.md §2.11). Spans go to
// OTEL_EXPORTER_OTLP_ENDPOINT over OTLP/HTTP; without it, nothing is set up and spans are no-ops.
import { type Context, context, type Link, type SpanKind, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import {
  BasicTracerProvider,
  BatchSpanProcessor,
  ParentBasedSampler,
  type Sampler,
  SamplingDecision,
  type SpanExporter,
  type SpanProcessor,
  TraceIdRatioBasedSampler,
} from "@opentelemetry/sdk-trace-base";
import { idGenerator } from "./spans.ts";

export type Telemetry = { flush: () => Promise<void> };

// Executions and pipeline runs are few, so their traces are all kept; the attribute marks their
// root spans. Everything else (API requests) is sampled by OTEL_TRACES_SAMPLER_ARG.
export const SUBJECT_ATTRIBUTES = ["jobjockey.execution.id", "jobjockey.pipeline_run.id"];

export function subjectSampler(ratio: number): Sampler {
  const others = new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(ratio) });
  return {
    shouldSample(
      ctx: Context,
      traceId: string,
      name: string,
      kind: SpanKind,
      attributes,
      links: Link[],
    ) {
      if (SUBJECT_ATTRIBUTES.some((key) => attributes[key] !== undefined)) {
        return { decision: SamplingDecision.RECORD_AND_SAMPLED };
      }
      return others.shouldSample(ctx, traceId, name, kind, attributes, links);
    },
    toString: () => `SubjectSampler{${others.toString()}}`,
  };
}

const ratioFrom = (value: string | undefined) => {
  const ratio = Number(value ?? "1");
  return Number.isFinite(ratio) && ratio >= 0 && ratio <= 1 ? ratio : 1;
};

const EXPORT_TIMEOUT_MS = 3000;

let started: Telemetry | null = null;

// Sets up the global tracer provider once per process. `exporter` replaces OTLP (tests).
export function startTelemetry(
  serviceName: string,
  env: NodeJS.ProcessEnv = process.env,
  exporter?: SpanExporter,
): Telemetry | null {
  if (started) return started;
  if (!exporter && !env.OTEL_EXPORTER_OTLP_ENDPOINT) return null;
  const processor: SpanProcessor = new BatchSpanProcessor(
    exporter ??
      new OTLPTraceExporter({
        // Each invocation waits for its spans to be sent; an unreachable collector must not hold
        // it for the default 10 seconds.
        timeoutMillis: Number(env.OTEL_EXPORTER_OTLP_TIMEOUT ?? EXPORT_TIMEOUT_MS),
      }),
  );
  const provider = new BasicTracerProvider({
    resource: resourceFromAttributes({ "service.name": env.OTEL_SERVICE_NAME ?? serviceName }),
    idGenerator,
    sampler: subjectSampler(ratioFrom(env.OTEL_TRACES_SAMPLER_ARG)),
    spanProcessors: [processor],
  });
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  trace.setGlobalTracerProvider(provider);
  started = {
    flush: async () => {
      try {
        await provider.forceFlush();
      } catch (e) {
        // Traces are not worth failing the invocation for.
        console.error(
          JSON.stringify({
            message: "failed to export spans",
            error: e instanceof Error ? e.message : String(e),
          }),
        );
      }
    },
  };
  return started;
}

// Wraps a Lambda handler: sets up the SDK on first use, and exports the spans of each invocation
// before it returns (a frozen Lambda would not send them).
export function withTelemetry<A extends unknown[], R>(
  serviceName: string,
  handler: (...args: A) => Promise<R>,
): (...args: A) => Promise<R> {
  return async (...args) => {
    const telemetry = startTelemetry(serviceName);
    try {
      return await handler(...args);
    } finally {
      await telemetry?.flush();
    }
  };
}
