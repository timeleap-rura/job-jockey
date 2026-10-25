// A span per API request (docs/design.md §2.11). Requests are traces of their own; runs, stops and
// retries link them to the trace of the execution or pipeline run they act on (services.ts).
import { tracer } from "@job-jockey/core/telemetry";
import { SpanKind, SpanStatusCode } from "@opentelemetry/api";
import type { MiddlewareHandler } from "hono";

export const requestSpan: MiddlewareHandler = (c, next) =>
  tracer.startActiveSpan(
    // Renamed after the RPC once it is routed (rpc.ts).
    c.req.method,
    {
      kind: SpanKind.SERVER,
      attributes: { "http.request.method": c.req.method, "url.path": c.req.path },
    },
    async (span) => {
      try {
        await next();
        span.setAttribute("http.response.status_code", c.res.status);
        if (c.res.status >= 500) span.setStatus({ code: SpanStatusCode.ERROR });
      } finally {
        span.end();
      }
    },
  );
