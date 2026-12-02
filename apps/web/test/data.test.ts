import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import {
  ActivateJobScheduleRequestSchema,
  ErrorSchema,
  ExecutionStatus,
  NodeStatus,
  PROTOBUF,
  RunJobRequestSchema,
} from "@job-jockey/proto";
import { describe, expect, it, vi } from "vitest";
import { canExecute, createConsoleApi, permissionsOf, runNodes } from "../src/data.ts";
import { ApiError } from "../src/query.ts";
import { operator, pipelineRun, viewer } from "./support/console.tsx";

// The real generated clients over a fetch that records requests and answers `respond` (JSON
// bodies in the protobuf JSON form, which the clients read as well as binary).
const setup = (respond: (req: Request) => Response = () => Response.json({ items: [] })) => {
  const requests: Request[] = [];
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    requests.push(req);
    return respond(req);
  });
  const api = createConsoleApi({ baseUrl: "http://console.test/api/v1", fetch });
  const last = () => {
    const req = requests[requests.length - 1] as Request;
    const url = new URL(req.url);
    return { method: req.method, path: url.pathname + url.search, req };
  };
  return { api, last };
};

// One resource, wrapped the way single-resource responses are.
const wrapped = (key: string) => () => Response.json({ [key]: { id: "x", name: "x" } });

describe("createConsoleApi", () => {
  it("reads lists, unwrapping them", async () => {
    const { api, last } = setup(() => Response.json({ items: [{ name: "x" }] }));
    expect((await api.listJobs()).map((j) => j.name)).toEqual(["x"]);
    expect(last().path).toBe("/api/v1/jobs");
    expect((await api.listPipelines()).map((p) => p.name)).toEqual(["x"]);
    expect(last().path).toBe("/api/v1/pipelines");
    expect(last().req.headers.get("accept")).toBe(PROTOBUF);
  });

  it("reads single resources, unwrapping them", async () => {
    const cases: [string, (api: ReturnType<typeof setup>["api"]) => Promise<unknown>, string][] = [
      ["job", (api) => api.getJob("a b"), "/api/v1/jobs/a%20b"],
      ["pipeline", (api) => api.getPipeline("etl"), "/api/v1/pipelines/etl"],
      ["execution", (api) => api.getExecution("e1"), "/api/v1/executions/e1"],
      ["run", (api) => api.getPipelineRun("r1"), "/api/v1/pipeline-runs/r1"],
      ["revision", (api) => api.getConfigRevision("c1"), "/api/v1/config/revisions/c1"],
    ];
    for (const [key, call, path] of cases) {
      const { api, last } = setup(wrapped(key));
      // Jobs and pipelines have no id; the unknown field is ignored.
      expect(await call(api)).toMatchObject(
        key === "job" || key === "pipeline" ? { name: "x" } : { id: "x" },
      );
      expect(last().path).toBe(path);
    }
    const me = setup(() => Response.json({ me: { client: { id: "ci" } } }));
    expect((await me.api.me()).principal).toMatchObject({ case: "client", value: { id: "ci" } });
  });

  it("sends only the filters that are set, statuses as enum values", async () => {
    const { api, last } = setup(() => Response.json({ items: [], nextCursor: "n1" }));
    const page = await api.listExecutions({ job: "extract", status: "FAILED", limit: 20 });
    expect(page).toEqual({ items: [], nextCursor: "n1" });
    expect(last().path).toBe(
      "/api/v1/executions?job=extract&status=EXECUTION_STATUS_FAILED&limit=20",
    );
    await api.listPipelineRuns({});
    expect(last().path).toBe("/api/v1/pipeline-runs");
    await api.listPipelineRuns({ pipeline: "etl", status: "RUNNING" });
    expect(last().path).toBe("/api/v1/pipeline-runs?pipeline=etl&status=EXECUTION_STATUS_RUNNING");
    await api.listAuditLogs({ action: "config.apply" });
    expect(last().path).toBe("/api/v1/audit-logs?action=config.apply");
  });

  it("reads logs with times in milliseconds", async () => {
    const { api, last } = setup(() =>
      Response.json({
        events: [{ timestamp: "1970-01-01T00:00:01.500Z", message: "hi" }, { message: "?" }],
        nextToken: "t",
        running: true,
      }),
    );
    expect(await api.getLogs("e1", { since: 5 })).toEqual({
      events: [
        { timestamp: 1500, message: "hi" },
        { timestamp: 0, message: "?" },
      ],
      nextToken: "t",
      running: true,
    });
    expect(last().path).toBe("/api/v1/executions/e1/logs?since=1970-01-01T00%3A00%3A00.005Z");
    const caughtUp = setup(() => Response.json({}));
    expect(await caughtUp.api.getLogs("e1", { nextToken: "t" })).toEqual({
      events: [],
      running: false,
    });
    const tail = setup(() => Response.json({ olderToken: "o" }));
    expect(await tail.api.getLogs("e1", { tail: true })).toEqual({
      events: [],
      running: false,
      olderToken: "o",
    });
    expect(tail.last().path).toBe("/api/v1/executions/e1/logs?tail=true");
    await tail.api.getLogs("e1", { olderToken: "o" });
    expect(tail.last().path).toBe("/api/v1/executions/e1/logs?olderToken=o");
  });

  it("starts and stops runs, sending the Idempotency-Key and the overrides", async () => {
    const { api, last } = setup((req) => {
      const path = new URL(req.url).pathname;
      return Response.json(
        path.startsWith("/api/v1/jobs") || path.startsWith("/api/v1/executions")
          ? { execution: { id: "x", status: "EXECUTION_STATUS_PENDING" } }
          : { run: { id: "x" } },
        { status: 202 },
      );
    });
    expect(await api.runJob("extract", { input: { a: 1 } }, "k1")).toMatchObject({
      id: "x",
      status: ExecutionStatus.PENDING,
    });
    const run = last();
    expect([run.method, run.path]).toEqual(["POST", "/api/v1/jobs/extract/runs"]);
    expect(run.req.headers.get("idempotency-key")).toBe("k1");
    expect(run.req.headers.get("content-type")).toBe(PROTOBUF);
    const body = fromBinary(RunJobRequestSchema, new Uint8Array(await run.req.arrayBuffer()));
    expect([body.name, body.input]).toEqual(["extract", { a: 1 }]);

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

  it("activates schedules of jobs and pipelines, and stops them", async () => {
    const { api, last } = setup(() =>
      Response.json({ schedule: { name: "every-minute", activeUntil: "2026-12-01T10:30:00Z" } }),
    );
    const job = { kind: "job", name: "demo" } as const;
    const pipeline = { kind: "pipeline", name: "etl" } as const;
    expect(await api.activateSchedule(job, "every-minute", 30)).toMatchObject({
      name: "every-minute",
    });
    expect([last().method, last().path]).toEqual([
      "POST",
      "/api/v1/jobs/demo/schedules/every-minute/activations",
    ]);
    const body = fromBinary(
      ActivateJobScheduleRequestSchema,
      new Uint8Array(await last().req.arrayBuffer()),
    );
    expect(body.minutes).toBe(30);
    await api.activateSchedule(pipeline, "every-minute", 5);
    expect(last().path).toBe("/api/v1/pipelines/etl/schedules/every-minute/activations");
    await api.stopScheduleActivation(job, "every-minute");
    expect(last().path).toBe("/api/v1/jobs/demo/schedules/every-minute/activations/stop");
    await api.stopScheduleActivation(pipeline, "every-minute");
    expect(last().path).toBe("/api/v1/pipelines/etl/schedules/every-minute/activations/stop");
  });

  it("throws ApiError with what failed, the status and the API's message", async () => {
    const { api } = setup(
      () =>
        new Response(
          toBinary(ErrorSchema, create(ErrorSchema, { message: 'job "x" does not exist' })),
          { status: 404, headers: { "content-type": PROTOBUF } },
        ),
    );
    const error = await api.getJob("x").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({
      status: 404,
      message: 'GET /jobs/x failed: 404 (job "x" does not exist)',
    });
  });

  it("treats a response without its resource as a failure", async () => {
    const { api } = setup(() => Response.json({}));
    await expect(api.getExecution("e1")).rejects.toMatchObject({
      status: 502,
      message: "GET /executions/e1 failed: empty response",
    });
  });

  it("lets network errors through", async () => {
    const api = createConsoleApi({
      baseUrl: "http://console.test/api/v1",
      fetch: async () => {
        throw new TypeError("Failed to fetch");
      },
    });
    await expect(api.listJobs()).rejects.toThrow(TypeError);
  });
});

describe("helpers", () => {
  it("reads the principal's permissions", () => {
    expect(canExecute(operator)).toBe(true);
    expect(canExecute(viewer)).toBe(false);
    expect(permissionsOf({ ...operator, principal: { case: undefined } })).toEqual([]);
  });

  it("flattens the nodes of a run", () => {
    const [first, , last] = runNodes(pipelineRun());
    expect(first).toMatchObject({
      id: "extract-orders",
      job: "extract",
      status: NodeStatus.SUCCEEDED,
      executionId: "33333333-3333-4333-8333-333333333333",
    });
    expect(last).toMatchObject({ id: "load", dependsOn: ["extract-orders", "extract-customers"] });
    expect(runNodes(pipelineRun({ nodes: [{ status: NodeStatus.PENDING }] }))).toEqual([
      expect.objectContaining({ id: "", job: "", dependsOn: [], triggerRule: 0 }),
    ]);
  });
});
