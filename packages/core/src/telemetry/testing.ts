// Collects the spans of a test in memory. The global tracer provider can be set only once per
// process, so every test file shares one exporter; call reset() before each test.
import { context, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { subjectSampler } from "./sdk.ts";
import { idGenerator } from "./spans.ts";

let exporter: InMemorySpanExporter | undefined;

export function recordedSpans(): InMemorySpanExporter {
  if (!exporter) {
    exporter = new InMemorySpanExporter();
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    trace.setGlobalTracerProvider(
      new BasicTracerProvider({
        idGenerator,
        sampler: subjectSampler(1),
        spanProcessors: [new SimpleSpanProcessor(exporter)],
      }),
    );
  }
  return exporter;
}
