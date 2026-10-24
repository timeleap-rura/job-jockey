import { create, toBinary } from "@bufbuild/protobuf";
import { describe, expect, it } from "vitest";
import {
  decodeBody,
  ExecutionStatus,
  encodeBody,
  GetExecutionLogsRequestSchema,
  HttpCodecError,
  Job_EcsTargetSchema,
  JSON_TYPE,
  ListExecutionsRequestSchema,
  PROTOBUF,
  RunJobRequestSchema,
  requestFromParams,
  requestToHttp,
  ScheduleSchema,
  wantsProtobuf,
} from "../src/index.ts";

const codecError = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    if (e instanceof HttpCodecError) return { status: e.status, message: e.message };
    throw e;
  }
  throw new Error("did not throw");
};

describe("wantsProtobuf", () => {
  it("is true only when Accept lists protobuf", () => {
    expect(wantsProtobuf(PROTOBUF)).toBe(true);
    expect(wantsProtobuf(`${JSON_TYPE}, ${PROTOBUF};q=0.9`)).toBe(true);
    expect(wantsProtobuf("*/*")).toBe(false);
    expect(wantsProtobuf(undefined)).toBe(false);
  });
});

describe("bodies", () => {
  const request = create(RunJobRequestSchema, {
    name: "nightly",
    input: { date: "2026-10-01" },
    timeoutSeconds: 60,
  });

  it("round-trips binary and JSON", () => {
    for (const protobuf of [true, false]) {
      const { body, contentType } = encodeBody(RunJobRequestSchema, request, protobuf);
      const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
      expect(decodeBody(RunJobRequestSchema, `${contentType}; charset=utf-8`, bytes)).toEqual(
        request,
      );
    }
  });

  it("writes JSON with JSON field names", () => {
    expect(encodeBody(RunJobRequestSchema, request, false)).toEqual({
      body: '{"name":"nightly","input":{"date":"2026-10-01"},"timeoutSeconds":60}',
      contentType: JSON_TYPE,
    });
  });

  it("reads an empty body as the empty message", () => {
    expect(decodeBody(RunJobRequestSchema, undefined, new Uint8Array())).toEqual(
      create(RunJobRequestSchema),
    );
  });

  it("rejects malformed bodies with 400", () => {
    expect(
      codecError(() => decodeBody(RunJobRequestSchema, PROTOBUF, Uint8Array.of(0xff))),
    ).toMatchObject({ status: 400, message: expect.stringContaining("invalid protobuf body") });
    expect(
      codecError(() => decodeBody(RunJobRequestSchema, JSON_TYPE, new TextEncoder().encode("{"))),
    ).toEqual({ status: 400, message: "invalid JSON body" });
    expect(
      codecError(() =>
        decodeBody(RunJobRequestSchema, JSON_TYPE, new TextEncoder().encode('{"nope":1}')),
      ),
    ).toMatchObject({ status: 400, message: expect.stringContaining("nope") });
  });

  it("rejects other content types with 415", () => {
    expect(
      codecError(() =>
        decodeBody(RunJobRequestSchema, "text/plain", toBinary(RunJobRequestSchema, request)),
      ),
    ).toMatchObject({ status: 415 });
  });
});

describe("requestFromParams", () => {
  it("reads query parameters by JSON name and path parameters by field name", () => {
    const req = requestFromParams(
      GetExecutionLogsRequestSchema,
      { id: "0b5e0f4e-7c2b-4d55-9a53-5f3a1c1d8e01" },
      new URLSearchParams("nextToken=abc&since=2026-10-01T00:00:00Z&id=ignored"),
    );
    expect(req.id).toBe("0b5e0f4e-7c2b-4d55-9a53-5f3a1c1d8e01");
    expect(req.nextToken).toBe("abc");
    expect(req.since?.seconds).toBe(BigInt(Date.parse("2026-10-01T00:00:00Z") / 1000));
  });

  it("accepts proto field names, enum names and numeric strings", () => {
    const req = requestFromParams(
      ListExecutionsRequestSchema,
      {},
      new URLSearchParams("status=EXECUTION_STATUS_FAILED&limit=20"),
    );
    expect(req).toMatchObject({ status: ExecutionStatus.FAILED, limit: 20 });
  });

  it("reads booleans and repeated fields", () => {
    expect(requestFromParams(ScheduleSchema, {}, new URLSearchParams("enabled=true")).enabled).toBe(
      true,
    );
    expect(
      requestFromParams(Job_EcsTargetSchema, {}, new URLSearchParams("subnets=a&subnets=b"))
        .subnets,
    ).toEqual(["a", "b"]);
  });

  it("rejects unknown parameters and bad values with 400", () => {
    expect(
      codecError(() =>
        requestFromParams(ListExecutionsRequestSchema, {}, new URLSearchParams("x=1")),
      ),
    ).toEqual({ status: 400, message: 'unknown query parameter "x"' });
    expect(
      codecError(() =>
        requestFromParams(ListExecutionsRequestSchema, {}, new URLSearchParams("status=NOPE")),
      ),
    ).toMatchObject({ status: 400 });
  });
});

describe("requestToHttp", () => {
  const logs = { method: "GET", path: "/executions/{id}/logs", pathParams: ["id"] } as const;

  it("fills the path and puts the other set fields in the query string", () => {
    const req = create(GetExecutionLogsRequestSchema, { id: "a/b", nextToken: "t" });
    expect(requestToHttp(logs, GetExecutionLogsRequestSchema, req, true)).toEqual({
      path: "/executions/a%2Fb/logs?nextToken=t",
    });
    const list = create(ListExecutionsRequestSchema, { status: ExecutionStatus.RUNNING });
    expect(
      requestToHttp(
        { method: "GET", path: "/executions", pathParams: [] },
        ListExecutionsRequestSchema,
        list,
        true,
      ),
    ).toEqual({ path: "/executions?status=EXECUTION_STATUS_RUNNING" });
  });

  it("repeats the key of a repeated field", () => {
    const target = create(Job_EcsTargetSchema, { subnets: ["a", "b"] });
    expect(
      requestToHttp(
        { method: "GET", path: "/x", pathParams: [] },
        Job_EcsTargetSchema,
        target,
        true,
      ).path,
    ).toBe("/x?subnets=a&subnets=b");
  });

  it("sends POST fields in the body", () => {
    const req = create(RunJobRequestSchema, { name: "nightly", timeoutSeconds: 5 });
    const route = { method: "POST", path: "/jobs/{name}/runs", pathParams: ["name"] } as const;
    expect(requestToHttp(route, RunJobRequestSchema, req, true)).toEqual({
      path: "/jobs/nightly/runs",
      body: { body: toBinary(RunJobRequestSchema, req), contentType: PROTOBUF },
    });
  });

  it("requires path fields", () => {
    const req = create(GetExecutionLogsRequestSchema);
    expect(() => requestToHttp(logs, GetExecutionLogsRequestSchema, req, true)).toThrow(
      "jobjockey.v1.GetExecutionLogsRequest.id is required for /executions/{id}/logs",
    );
  });

  it("refuses messages that do not fit in a query string", () => {
    const schedule = create(ScheduleSchema, { input: { a: 1 } });
    expect(() =>
      requestToHttp({ method: "GET", path: "/x", pathParams: [] }, ScheduleSchema, schedule, true),
    ).toThrow("jobjockey.v1.Schedule.input cannot be sent in a query string");
  });
});
