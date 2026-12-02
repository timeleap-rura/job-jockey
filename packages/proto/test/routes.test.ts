import { create, createFileRegistry, fromJson, setExtension, toJson } from "@bufbuild/protobuf";
import { pathToString } from "@bufbuild/protobuf/reflect";
import {
  FileDescriptorProtoSchema,
  type MethodOptions,
  MethodOptionsSchema,
} from "@bufbuild/protobuf/wkt";
import { createValidator } from "@bufbuild/protovalidate";
import { describe, expect, it } from "vitest";
import {
  ExecutionStatus,
  ExecutionStatusSchema,
  enumLabel,
  enumValue,
  file_jobjockey_v1_http,
  HttpMethod,
  HttpRuleSchema,
  http,
  ListExecutionsRequestSchema,
  NodeStatus,
  NodeStatusSchema,
  OverridableField,
  OverridableFieldSchema,
  Permission,
  permission,
  RunJobRequestSchema,
  routes,
} from "../src/index.ts";

describe("routes", () => {
  it("serves every RPC at the paths of the REST API", () => {
    const table = routes().map(
      (r) => `${r.method} ${r.path} ${r.permission} ${r.successStatus} ${r.rpc.name}`,
    );
    expect(table).toEqual([
      "GET /me read 200 GetMe",
      "GET /jobs read 200 ListJobs",
      "GET /jobs/{name} read 200 GetJob",
      "GET /schedules read 200 ListSchedules",
      "POST /jobs/{name}/schedules/{schedule}/activations execute 200 ActivateJobSchedule",
      "POST /jobs/{name}/schedules/{schedule}/activations/stop execute 200 StopJobScheduleActivation",
      "POST /jobs/{name}/runs execute 202 RunJob",
      "GET /executions read 200 ListExecutions",
      "GET /executions/{id} read 200 GetExecution",
      "POST /executions/{id}/stop execute 202 StopExecution",
      "GET /executions/{id}/logs read 200 GetExecutionLogs",
      "GET /pipelines read 200 ListPipelines",
      "GET /pipelines/{name} read 200 GetPipeline",
      "POST /pipelines/{name}/runs execute 202 RunPipeline",
      "GET /pipeline-runs read 200 ListPipelineRuns",
      "GET /pipeline-runs/{id} read 200 GetPipelineRun",
      "POST /pipeline-runs/{id}/stop execute 202 StopPipelineRun",
      "POST /pipeline-runs/{id}/retry execute 202 RetryPipelineRun",
      "POST /pipelines/{name}/schedules/{schedule}/activations execute 200 ActivatePipelineSchedule",
      "POST /pipelines/{name}/schedules/{schedule}/activations/stop execute 200 StopPipelineScheduleActivation",
      "GET /audit-logs read 200 ListAuditLogs",
      "GET /config/revisions read 200 ListConfigRevisions",
      "GET /config/revisions/{id} read 200 GetConfigRevision",
    ]);
  });

  it("binds path placeholders to request fields", () => {
    const run = routes().find((r) => r.rpc.name === "RunJob");
    expect(run?.pathParams).toEqual(["name"]);
  });

  // A one-RPC service whose options are set by the test, to check that mistakes are caught.
  const serviceWith = (options: (o: MethodOptions) => void, requestFields: string[] = []) => {
    const methodOptions = create(MethodOptionsSchema);
    options(methodOptions);
    const registry = createFileRegistry(
      create(FileDescriptorProtoSchema, {
        name: "t.proto",
        package: "t",
        syntax: "proto3",
        dependency: ["jobjockey/v1/http.proto"],
        messageType: [
          {
            name: "Req",
            field: requestFields.map((name, i) => ({ name, number: i + 1, type: 9, label: 1 })),
          },
          { name: "Res" },
        ],
        service: [
          {
            name: "S",
            method: [
              { name: "M", inputType: ".t.Req", outputType: ".t.Res", options: methodOptions },
            ],
          },
        ],
      }),
      (name) =>
        name === `${file_jobjockey_v1_http.name}.proto` ? file_jobjockey_v1_http : undefined,
    );
    const service = registry.getService("t.S");
    if (!service) throw new Error("t.S not registered");
    return service;
  };
  const rule = (path: string) =>
    create(HttpRuleSchema, { method: HttpMethod.GET, path, successStatus: 0 });

  it("rejects an RPC without (http)", () => {
    const s = serviceWith((o) => setExtension(o, permission, Permission.READ));
    expect(() => routes([s])).toThrow("t.S.M has no (http) option");
  });

  it("rejects an RPC without (permission)", () => {
    const s = serviceWith((o) => setExtension(o, http, rule("/x")));
    expect(() => routes([s])).toThrow("t.S.M has no (permission) option");
  });

  it("rejects a placeholder that is not a request field", () => {
    const s = serviceWith(
      (o) => {
        setExtension(o, http, rule("/x/{id}/{other}"));
        setExtension(o, permission, Permission.READ);
      },
      ["id"],
    );
    expect(() => routes([s])).toThrow('t.Req has no field "other" for /x/{id}/{other}');
  });
});

describe("enumLabel", () => {
  it("drops the prefix of the value", () => {
    expect(enumLabel(ExecutionStatusSchema, ExecutionStatus.TIMED_OUT)).toBe("TIMED_OUT");
    expect(enumLabel(NodeStatusSchema, NodeStatus.UPSTREAM_FAILED)).toBe("UPSTREAM_FAILED");
  });

  it("falls back to the number of an unknown value", () => {
    expect(enumLabel(ExecutionStatusSchema, 99)).toBe("99");
  });
});

describe("enumValue", () => {
  it("reads lower-case, upper-case and camelCase labels", () => {
    expect(enumValue(ExecutionStatusSchema, "TIMED_OUT")).toBe(ExecutionStatus.TIMED_OUT);
    expect(enumValue(NodeStatusSchema, "upstream_failed")).toBe(NodeStatus.UPSTREAM_FAILED);
    expect(enumValue(OverridableFieldSchema, "timeoutSeconds")).toBe(
      OverridableField.TIMEOUT_SECONDS,
    );
  });

  it("rejects unknown labels and the unspecified value", () => {
    expect(() => enumValue(ExecutionStatusSchema, "DONE")).toThrow(
      'jobjockey.v1.ExecutionStatus has no value "DONE"',
    );
    expect(() => enumValue(ExecutionStatusSchema, "unspecified")).toThrow();
  });
});

describe("JSON form", () => {
  it("reads query parameters by their JSON names", () => {
    const req = fromJson(ListExecutionsRequestSchema, {
      job: "nightly",
      status: "EXECUTION_STATUS_FAILED",
      from: "2026-10-01T00:00:00Z",
      limit: 20,
    });
    expect(req.status).toBe(ExecutionStatus.FAILED);
    expect(req.from?.seconds).toBe(BigInt(Date.parse("2026-10-01T00:00:00Z") / 1000));
    expect(toJson(ListExecutionsRequestSchema, req)).toEqual({
      job: "nightly",
      status: "EXECUTION_STATUS_FAILED",
      from: "2026-10-01T00:00:00Z",
      limit: 20,
    });
  });
});

describe("validation", () => {
  const validator = createValidator();

  it("accepts a valid request", () => {
    const req = create(RunJobRequestSchema, { name: "nightly-report", timeoutSeconds: 60 });
    expect(validator.validate(RunJobRequestSchema, req).kind).toBe("valid");
  });

  it("rejects a bad name and timeout", () => {
    const req = create(RunJobRequestSchema, { name: "Nightly_Report", timeoutSeconds: 0 });
    const result = validator.validate(RunJobRequestSchema, req);
    expect(result.kind).toBe("invalid");
    if (result.kind !== "invalid") return;
    expect(result.error.violations.map((v) => pathToString(v.field))).toEqual([
      "name",
      "timeout_seconds",
    ]);
  });

  it("rejects a limit out of range and a cursor that is not a UUID", () => {
    const req = create(ListExecutionsRequestSchema, { cursor: "x", limit: 201 });
    const result = validator.validate(ListExecutionsRequestSchema, req);
    expect(result.kind).toBe("invalid");
    if (result.kind !== "invalid") return;
    expect(result.error.violations.map((v) => pathToString(v.field))).toEqual(["cursor", "limit"]);
  });
});
