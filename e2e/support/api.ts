// The API as the integration tests use it: the generated clients over an app (createApp), and the
// messages they return as plain objects (status labels, ISO times, null for unset) so that the
// assertions read like the records they check.
import { type JsonValue, toJson } from "@bufbuild/protobuf";
import { type Timestamp, timestampDate, type Value, ValueSchema } from "@bufbuild/protobuf/wkt";
import {
  ApiError,
  createClient,
  type Execution,
  ExecutionService,
  enumLabel,
  NodeStatusSchema,
  type PipelineRun,
  PipelineService,
  TriggerSchema,
} from "@job-jockey/proto";

export const apiClients = (app: {
  request: (url: string, init?: RequestInit) => Response | Promise<Response>;
}) => {
  const transport = {
    baseUrl: "http://api.e2e/api/v1",
    headers: () => ({ authorization: "Bearer t" }),
    fetch: async (url: string | URL | Request, init?: RequestInit) =>
      app.request(String(url), init),
  };
  return {
    executions: createClient(ExecutionService, transport),
    pipelines: createClient(PipelineService, transport),
  };
};

// The status of a call that failed (e.g. 409), or 2xx when it succeeded.
export const statusOf = (call: Promise<unknown>) =>
  call.then(
    () => 202,
    (e: unknown) => {
      if (e instanceof ApiError) return e.status;
      throw e;
    },
  );

// NodeStatus is ExecutionStatus plus UPSTREAM_FAILED, with the same numbers.
const label = (status: number) => enumLabel(NodeStatusSchema, status);
const iso = (t: Timestamp | undefined) => (t ? timestampDate(t).toISOString() : null);
const json = (v: Value | undefined): JsonValue => (v ? toJson(ValueSchema, v) : null);
const errorOf = (e: { error: string; cause?: string } | undefined) =>
  e ? { error: e.error, cause: e.cause ?? null } : null;
const present = <T>(what: string, value: T | undefined): T => {
  if (value === undefined) throw new Error(`the response has no ${what}`);
  return value;
};

export const executionView = (message: Execution | undefined) => {
  const e = present("execution", message);
  return {
    id: e.id,
    status: label(e.status),
    trigger: enumLabel(TriggerSchema, e.trigger).toLowerCase(),
    schedule: e.schedule ?? null,
    queuedAt: iso(e.queuedAt),
    startedAt: iso(e.startedAt),
    finishedAt: iso(e.finishedAt),
    scheduledAt: iso(e.scheduledAt),
    input: e.input ?? null,
    output: json(e.output),
    error: errorOf(e.error),
    attempts: e.attempts.map((a) => ({ attempt: a.attempt, status: label(a.status) })),
  };
};
export type ExecutionView = ReturnType<typeof executionView>;

export const runView = (message: PipelineRun | undefined) => {
  const r = present("run", message);
  return {
    id: r.id,
    status: label(r.status),
    trigger: enumLabel(TriggerSchema, r.trigger).toLowerCase(),
    schedule: r.schedule ?? null,
    retryOf: r.retryOf ?? null,
    error: errorOf(r.error),
    nodes: r.nodes.map((n) => ({
      id: n.node?.id ?? "",
      status: label(n.status),
      executionId: n.executionId ?? null,
    })),
  };
};
export type RunView = ReturnType<typeof runView>;
