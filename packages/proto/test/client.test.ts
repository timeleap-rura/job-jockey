import { createHash } from "node:crypto";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { describe, expect, it, vi } from "vitest";
import {
  ApiError,
  CONTENT_SHA256,
  createClient,
  ErrorSchema,
  ExecutionService,
  ExecutionStatus,
  JobService,
  JSON_TYPE,
  PROTOBUF,
  RunJobRequestSchema,
  RunJobResponseSchema,
  sha256Hex,
} from "../src/index.ts";

const BASE = "https://jobs.example.com/api/v1";

const respond = (
  status: number,
  body: ConstructorParameters<typeof Response>[0],
  contentType?: string,
) => new Response(body, { status, headers: contentType ? { "content-type": contentType } : {} });

describe("createClient", () => {
  it("POSTs the request as protobuf and decodes the response", async () => {
    const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
      respond(
        202,
        toBinary(
          RunJobResponseSchema,
          create(RunJobResponseSchema, {
            execution: { id: "e1", job: "nightly", status: ExecutionStatus.PENDING },
          }),
        ),
        PROTOBUF,
      ),
    );
    const client = createClient(ExecutionService, {
      baseUrl: BASE,
      headers: async () => ({ authorization: "Bearer t" }),
      fetch,
    });

    const res = await client.runJob(
      { name: "nightly", input: { date: "2026-10-01" } },
      { headers: { "idempotency-key": "k1" } },
    );

    expect(res.execution).toMatchObject({ id: "e1", status: ExecutionStatus.PENDING });
    const [url, init] = fetch.mock.calls[0] ?? [];
    expect(url).toBe(`${BASE}/jobs/nightly/runs`);
    expect(init).toMatchObject({
      method: "POST",
      headers: {
        accept: PROTOBUF,
        "content-type": PROTOBUF,
        authorization: "Bearer t",
        "idempotency-key": "k1",
      },
    });
    const body = init?.body as Uint8Array<ArrayBuffer>;
    expect((init?.headers as Record<string, string> | undefined)?.[CONTENT_SHA256]).toBe(
      createHash("sha256").update(body).digest("hex"),
    );
    expect(fromBinary(RunJobRequestSchema, init?.body as Uint8Array).input).toEqual({
      date: "2026-10-01",
    });
  });

  it("GETs with the query string and reads JSON responses too", async () => {
    const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
      respond(200, '{"items":[{"name":"nightly"}]}', JSON_TYPE),
    );
    const client = createClient(JobService, { baseUrl: BASE, fetch });
    const signal = new AbortController().signal;

    const res = await client.listSchedules({ target: "nightly" }, { signal });

    expect(fetch.mock.calls[0]?.[0]).toBe(`${BASE}/schedules?target=nightly`);
    expect(fetch.mock.calls[0]?.[1]).toMatchObject({ method: "GET", signal });
    expect(fetch.mock.calls[0]?.[1]).not.toHaveProperty("body");
    expect(fetch.mock.calls[0]?.[1]?.headers).not.toHaveProperty(CONTENT_SHA256);
    expect(res.items.map((s) => s.name)).toEqual(["nightly"]);
  });

  it("throws ApiError with the server's message", async () => {
    const body = toBinary(ErrorSchema, create(ErrorSchema, { message: 'job "x" does not exist' }));
    const client = createClient(JobService, {
      baseUrl: BASE,
      fetch: async () => respond(404, body, PROTOBUF),
    });
    const err = await client.getJob({ name: "x" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 404, message: 'job "x" does not exist' });
  });

  it("falls back to the status for errors that are not ours", async () => {
    const proxyError = createClient(JobService, {
      baseUrl: BASE,
      fetch: async () =>
        new Response("<html>", {
          status: 502,
          statusText: "Bad Gateway",
          headers: { "content-type": "text/html" },
        }),
    });
    await expect(proxyError.listJobs()).rejects.toMatchObject({
      status: 502,
      message: "Bad Gateway",
    });

    const bare = createClient(JobService, { baseUrl: BASE, fetch: async () => respond(503, null) });
    await expect(bare.listJobs()).rejects.toMatchObject({ status: 503, message: "HTTP 503" });
  });

  it("ignores unknown response fields, and reports undecodable responses as 502", async () => {
    const newer = createClient(JobService, {
      baseUrl: BASE,
      fetch: async () => respond(200, '{"items":[{"name":"a","addedLater":1}]}', JSON_TYPE),
    });
    expect((await newer.listJobs()).items.map((j) => j.name)).toEqual(["a"]);

    const broken = createClient(JobService, {
      baseUrl: BASE,
      fetch: async () => respond(200, "<html>", "text/html"),
    });
    await expect(broken.listJobs()).rejects.toMatchObject({
      status: 502,
      message: expect.stringContaining("invalid response: unsupported Content-Type"),
    });
  });

  it("uses the global fetch by default", async () => {
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(respond(200, "{}", JSON_TYPE));
    try {
      await createClient(JobService, { baseUrl: BASE }).listJobs();
      expect(spy).toHaveBeenCalledWith(`${BASE}/jobs`, expect.anything());
    } finally {
      spy.mockRestore();
    }
  });

  it("hashes JSON bodies as their UTF-8 bytes", async () => {
    expect(await sha256Hex('{"name":"夜間"}')).toBe(
      createHash("sha256").update('{"name":"夜間"}', "utf8").digest("hex"),
    );
    expect(await sha256Hex("")).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
  });
});
