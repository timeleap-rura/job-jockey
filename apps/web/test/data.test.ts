import { createClient } from "@job-scheduler/api/client";
import { describe, expect, it, vi } from "vitest";
import type { Api } from "../src/api.ts";
import { createConsoleApi } from "../src/data.ts";
import { ApiError } from "../src/query.ts";

// The real typed client over a fetch that records requests and answers `respond`.
const setup = (respond: (req: Request) => Response = () => Response.json({ items: [] })) => {
  const requests: Request[] = [];
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    requests.push(req);
    return respond(req);
  });
  const api = createConsoleApi(createClient("http://console.test", { fetch }) as unknown as Api);
  const last = () => {
    const req = requests[requests.length - 1] as Request;
    const url = new URL(req.url);
    return { method: req.method, path: url.pathname + url.search, req };
  };
  return { api, last };
};

describe("createConsoleApi", () => {
  it("reads lists and single resources", async () => {
    const { api, last } = setup((req) =>
      Response.json(
        new URL(req.url).pathname.endsWith("s") ? { items: [{ name: "x" }] } : { name: "x" },
      ),
    );
    expect(await api.listJobs()).toEqual([{ name: "x" }]);
    expect(last().path).toBe("/api/v1/jobs");
    expect(await api.listPipelines()).toEqual([{ name: "x" }]);
    expect(last().path).toBe("/api/v1/pipelines");
    await api.getJob("a b");
    expect(last().path).toBe("/api/v1/jobs/a%20b");
    await api.getPipeline("etl");
    expect(last().path).toBe("/api/v1/pipelines/etl");
    await api.me();
    expect(last().path).toBe("/api/v1/me");
    await api.getExecution("e1");
    expect(last().path).toBe("/api/v1/executions/e1");
    await api.getPipelineRun("r1");
    expect(last().path).toBe("/api/v1/pipeline-runs/r1");
    await api.getConfigRevision("c1");
    expect(last().path).toBe("/api/v1/config/revisions/c1");
  });

  it("sends only the filters that are set", async () => {
    const { api, last } = setup();
    await api.listExecutions({ job: "extract", status: "FAILED", cursor: undefined, limit: 20 });
    expect(last().path).toBe("/api/v1/executions?job=extract&status=FAILED&limit=20");
    await api.listPipelineRuns({});
    expect(last().path).toBe("/api/v1/pipeline-runs");
    await api.listAuditLogs({ action: "config.apply" });
    expect(last().path).toBe("/api/v1/audit-logs?action=config.apply");
    await api.getLogs("e1", { since: 5 });
    expect(last().path).toBe("/api/v1/executions/e1/logs?since=5");
  });

  it("starts and stops runs, sending the Idempotency-Key and the overrides", async () => {
    const { api, last } = setup(() => Response.json({ id: "x" }, { status: 202 }));
    expect(await api.runJob("extract", { input: { a: 1 } }, "k1")).toEqual({ id: "x" });
    const run = last();
    expect([run.method, run.path]).toEqual(["POST", "/api/v1/jobs/extract/runs"]);
    expect(run.req.headers.get("idempotency-key")).toBe("k1");
    expect(await run.req.json()).toEqual({ input: { a: 1 } });
    await api.runPipeline("etl", {}, "k2");
    expect(last().path).toBe("/api/v1/pipelines/etl/runs");
    await api.stopExecution("e1");
    expect([last().method, last().path]).toEqual(["POST", "/api/v1/executions/e1/stop"]);
    await api.stopPipelineRun("r1");
    expect(last().path).toBe("/api/v1/pipeline-runs/r1/stop");
    await api.retryPipelineRun("r1", "k3");
    expect([last().method, last().path]).toEqual(["POST", "/api/v1/pipeline-runs/r1/retry"]);
    expect(last().req.headers.get("idempotency-key")).toBe("k3");
  });

  it("throws ApiError with the status and the API's message", async () => {
    const { api } = setup(() =>
      Response.json({ error: { message: 'job "x" does not exist' } }, { status: 404 }),
    );
    const error = await api.getJob("x").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({
      status: 404,
      message: 'GET /jobs/x failed: 404 (job "x" does not exist)',
    });
  });

  it("keeps only the status for errors without a message", async () => {
    for (const body of ["not json", JSON.stringify({ other: 1 })]) {
      const { api } = setup(() => new Response(body, { status: 502 }));
      await expect(api.me()).rejects.toThrow(/^GET \/me failed: 502$/);
    }
  });

  it("treats a 200 as a failure where 202 is expected", async () => {
    const { api } = setup(() => Response.json({}));
    await expect(api.stopExecution("e1")).rejects.toMatchObject({ status: 200 });
  });
});
