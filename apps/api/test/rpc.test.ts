import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import {
  ApiError,
  createClient,
  ErrorSchema,
  ExecutionService,
  ExecutionStatus,
  JobService,
  JSON_TYPE,
  ListExecutionsResponseSchema,
  PROTOBUF,
  RunJobRequestSchema,
} from "@job-jockey/proto";
import type { CognitoAccessTokenPayload } from "aws-jwt-verify/jwt-model";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { AuthEnv } from "../src/auth.ts";
import { mountService, type RpcContext, rpcErrorHandler } from "../src/rpc.ts";

const ID = "0b5e0f4e-7c2b-4d55-9a53-5f3a1c1d8e01";

// "viewer" and "operator" are tokens of users with that role.
const verifier = {
  verify: async (token: string) => {
    if (token !== "viewer" && token !== "operator") throw new Error("bad signature");
    return {
      sub: "s",
      client_id: "c",
      username: "u",
      roles: [token],
    } as unknown as CognitoAccessTokenPayload;
  },
};

class Missing extends Error {}

const setup = () => {
  const seen: { rpc: string; request: unknown; ctx: RpcContext }[] = [];
  const app = new Hono<AuthEnv>().basePath("/api/v1");
  app.onError(
    rpcErrorHandler((err) =>
      err instanceof Missing ? { status: 404, message: err.message } : undefined,
    ),
  );
  mountService(app, verifier, JobService, {
    listJobs: () => ({ items: [{ name: "nightly", timeoutSeconds: 60 }] }),
    getJob: (req) => {
      throw new Missing(`job "${req.name}" does not exist`);
    },
    listSchedules: () => {
      throw new Error("boom");
    },
    activateJobSchedule: () => {
      throw new Error("not used");
    },
    stopJobScheduleActivation: () => {
      throw new Error("not used");
    },
  });
  mountService(app, verifier, ExecutionService, {
    runJob: (req, ctx) => {
      seen.push({ rpc: "runJob", request: req, ctx });
      return { execution: { id: ID, job: req.name, status: ExecutionStatus.PENDING } };
    },
    listExecutions: (req, ctx) => {
      seen.push({ rpc: "listExecutions", request: req, ctx });
      return { items: [], nextCursor: ID };
    },
    getExecution: () => ({}),
    stopExecution: () => ({}),
    getExecutionLogs: () => ({ running: false }),
  });
  const call = (path: string, init: RequestInit & { token?: string } = {}) => {
    const { token = "operator", headers, ...rest } = init;
    return app.request(`/api/v1${path}`, {
      ...rest,
      headers: { authorization: `Bearer ${token}`, ...(headers as Record<string, string>) },
    });
  };
  return { app, seen, call };
};

const errorOf = async (res: Response) =>
  res.headers.get("content-type") === PROTOBUF
    ? fromBinary(ErrorSchema, new Uint8Array(await res.arrayBuffer())).message
    : ((await res.json()) as { message: string }).message;

describe("mountService", () => {
  it("answers in JSON by default and in protobuf when asked", async () => {
    const { call } = setup();
    const json = await call("/jobs");
    expect(json.status).toBe(200);
    expect(json.headers.get("content-type")).toBe(JSON_TYPE);
    expect(await json.json()).toEqual({ items: [{ name: "nightly", timeoutSeconds: 60 }] });

    const binary = await call("/executions", { headers: { accept: PROTOBUF } });
    expect(binary.headers.get("content-type")).toBe(PROTOBUF);
    expect(
      fromBinary(ListExecutionsResponseSchema, new Uint8Array(await binary.arrayBuffer())),
    ).toMatchObject({ items: [], nextCursor: ID });
  });

  it("reads GET requests from the query string", async () => {
    const { call, seen } = setup();
    await call("/executions?job=nightly&status=EXECUTION_STATUS_FAILED&limit=20");
    expect(seen[0]?.request).toMatchObject({
      job: "nightly",
      status: ExecutionStatus.FAILED,
      limit: 20,
    });
  });

  it("reads POST bodies in either format, with the path winning", async () => {
    const { call, seen } = setup();
    const body = toBinary(
      RunJobRequestSchema,
      create(RunJobRequestSchema, { name: "other", input: { a: 1 } }),
    );
    const res = await call("/jobs/nightly/runs", {
      method: "POST",
      headers: { "content-type": PROTOBUF, "idempotency-key": "k1" },
      body,
    });
    expect(res.status).toBe(202);
    expect(seen[0]?.request).toMatchObject({ name: "nightly", input: { a: 1 } });
    expect(seen[0]?.ctx.headers.get("idempotency-key")).toBe("k1");
    expect(seen[0]?.ctx.principal).toMatchObject({ type: "user", roles: ["operator"] });

    await call("/jobs/nightly/runs", {
      method: "POST",
      headers: { "content-type": JSON_TYPE },
      body: '{"timeoutSeconds":30}',
    });
    expect(seen[1]?.request).toMatchObject({ name: "nightly", timeoutSeconds: 30 });

    await call("/jobs/nightly/runs", { method: "POST" });
    expect(seen[2]?.request).toMatchObject({ name: "nightly" });
    expect(seen[2]?.request).not.toHaveProperty("timeoutSeconds");
  });

  it("rejects requests that break the protovalidate rules", async () => {
    const { call, seen } = setup();
    const res = await call("/executions?limit=500&cursor=x");
    expect(res.status).toBe(400);
    expect(await errorOf(res)).toBe(
      "cursor: must be a valid UUID; limit: must be greater than or equal to 1 and less than or equal to 200",
    );
    const badName = await call("/jobs/Bad_Name/runs", { method: "POST" });
    expect(badName.status).toBe(400);
    expect(seen).toEqual([]);
  });

  it("rejects malformed requests", async () => {
    const { call } = setup();
    const unknown = await call("/executions?nope=1");
    expect(unknown.status).toBe(400);
    expect(await errorOf(unknown)).toBe('unknown query parameter "nope"');

    const text = await call("/jobs/nightly/runs", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "hi",
    });
    expect(text.status).toBe(415);
  });

  it("requires a token and the RPC's permission", async () => {
    const { call } = setup();
    expect((await call("/jobs", { token: "bad" })).status).toBe(401);
    const forbidden = await call("/jobs/nightly/runs", {
      method: "POST",
      token: "viewer",
      headers: { accept: PROTOBUF },
    });
    expect(forbidden.status).toBe(403);
    expect(await errorOf(forbidden)).toBe('permission "execute" required');
    expect((await call("/jobs", { token: "viewer" })).status).toBe(200);
  });

  it("maps handler errors, hiding unexpected ones", async () => {
    const { call } = setup();
    const missing = await call("/jobs/x");
    expect(missing.status).toBe(404);
    expect(await errorOf(missing)).toBe('job "x" does not exist');

    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const boom = await call("/schedules");
    expect(boom.status).toBe(500);
    expect(await errorOf(boom)).toBe("internal server error");
    expect(log).toHaveBeenCalled();
    log.mockRestore();
  });

  it("is what the generated client talks to", async () => {
    const { app } = setup();
    const transport = {
      baseUrl: "http://api.test/api/v1",
      headers: () => ({ authorization: "Bearer operator" }),
      fetch: async (url: string | URL | Request, init?: RequestInit) => app.request(url, init),
    };
    const executions = createClient(ExecutionService, transport);
    const jobs = createClient(JobService, transport);

    const run = await executions.runJob({ name: "nightly", timeoutSeconds: 10 });
    expect(run.execution).toMatchObject({
      id: ID,
      job: "nightly",
      status: ExecutionStatus.PENDING,
    });
    expect((await executions.listExecutions({ limit: 5 })).nextCursor).toBe(ID);

    const err = await jobs.getJob({ name: "x" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 404, message: 'job "x" does not exist' });
  });
});
