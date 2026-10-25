import { ROOT_CONTEXT, SpanKind, trace } from "@opentelemetry/api";
import { InMemorySpanExporter, SamplingDecision } from "@opentelemetry/sdk-trace-base";
import { describe, expect, test, vi } from "vitest";
import { startTelemetry, subjectSampler, withTelemetry } from "../src/telemetry/sdk.ts";

describe("subjectSampler", () => {
  const sample = (ratio: number, attributes: Record<string, string>) =>
    subjectSampler(ratio).shouldSample(
      ROOT_CONTEXT,
      "0f8b6c1e3d2a4b5c9e7f1a2b3c4d5e6f",
      "span",
      SpanKind.INTERNAL,
      attributes,
      [],
    ).decision;

  test("keeps every execution and pipeline run, and samples the rest", () => {
    expect(sample(0, { "jobjockey.execution.id": "x" })).toBe(SamplingDecision.RECORD_AND_SAMPLED);
    expect(sample(0, { "jobjockey.pipeline_run.id": "x" })).toBe(
      SamplingDecision.RECORD_AND_SAMPLED,
    );
    expect(sample(0, {})).toBe(SamplingDecision.NOT_RECORD);
    expect(sample(1, {})).toBe(SamplingDecision.RECORD_AND_SAMPLED);
    expect(subjectSampler(1).toString()).toMatch(/^SubjectSampler/);
  });
});

describe("startTelemetry", () => {
  test("does nothing without an endpoint", () => {
    expect(startTelemetry("test", {})).toBeNull();
  });

  test("exports the spans of each invocation before it returns", async () => {
    const exporter = new InMemorySpanExporter();
    const telemetry = startTelemetry("test", { OTEL_TRACES_SAMPLER_ARG: "bogus" }, exporter);
    expect(telemetry).not.toBeNull();
    // Set up once per process.
    expect(startTelemetry("test", {})).toBe(telemetry);

    const handler = withTelemetry("test", async (n: number) => {
      trace.getTracer("t").startSpan("work").end();
      return n + 1;
    });
    expect(await handler(1)).toBe(2);
    expect(exporter.getFinishedSpans().map((s) => s.name)).toEqual(["work"]);
    expect(exporter.getFinishedSpans()[0]?.resource.attributes["service.name"]).toBe("test");
  });

  test("does not fail the invocation when spans cannot be exported", async () => {
    const telemetry = startTelemetry("test", {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const provider = trace.getTracerProvider() as unknown as {
      getDelegate(): { forceFlush(): Promise<void> };
    };
    vi.spyOn(provider.getDelegate(), "forceFlush").mockRejectedValue(new Error("unreachable"));
    await telemetry?.flush();
    expect(error).toHaveBeenCalledWith(expect.stringContaining("unreachable"));
  });
});
