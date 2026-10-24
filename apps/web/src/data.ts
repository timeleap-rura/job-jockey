// What the console reads and does through the API, as plain functions over the typed Hono client
// (so screens depend on this interface, and tests can replace it).
import type { InferResponseType } from "hono/client";
import type { Api } from "./api.ts";
import { ApiError } from "./query.ts";

type V1 = Api["api"]["v1"];

export type Me = InferResponseType<V1["me"]["$get"], 200>;
export type Job = InferResponseType<V1["jobs"][":name"]["$get"], 200>;
export type Pipeline = InferResponseType<V1["pipelines"][":name"]["$get"], 200>;
export type Schedule = InferResponseType<V1["schedules"]["$get"], 200>["items"][number];
export type Execution = InferResponseType<V1["executions"][":id"]["$get"], 200>;
export type ExecutionPage = InferResponseType<V1["executions"]["$get"], 200>;
export type PipelineRun = InferResponseType<V1["pipeline-runs"][":id"]["$get"], 200>;
export type PipelineRunPage = InferResponseType<V1["pipeline-runs"]["$get"], 200>;
export type LogPage = InferResponseType<V1["executions"][":id"]["logs"]["$get"], 200>;
export type AuditLogPage = InferResponseType<V1["audit-logs"]["$get"], 200>;
export type ConfigRevision = InferResponseType<V1["config"]["revisions"][":id"]["$get"], 200>;
export type Status = Execution["status"];
export type NodeStatus = PipelineRun["nodes"][number]["status"];

export type RunOverride = { input?: Record<string, unknown>; timeoutSeconds?: number };
export type ExecutionFilter = { job?: string; status?: Status; cursor?: string; limit?: number };
export type PipelineRunFilter = {
  pipeline?: string;
  status?: Status;
  cursor?: string;
  limit?: number;
};

export interface ConsoleApi {
  me(): Promise<Me>;
  listJobs(): Promise<Job[]>;
  getJob(name: string): Promise<Job>;
  listPipelines(): Promise<Pipeline[]>;
  getPipeline(name: string): Promise<Pipeline>;
  listExecutions(filter: ExecutionFilter): Promise<ExecutionPage>;
  getExecution(id: string): Promise<Execution>;
  getLogs(id: string, query: { nextToken?: string; since?: number }): Promise<LogPage>;
  listPipelineRuns(filter: PipelineRunFilter): Promise<PipelineRunPage>;
  getPipelineRun(id: string): Promise<PipelineRun>;
  runJob(name: string, override: RunOverride, idempotencyKey: string): Promise<Execution>;
  runPipeline(name: string, override: RunOverride, idempotencyKey: string): Promise<PipelineRun>;
  stopExecution(id: string): Promise<Execution>;
  stopPipelineRun(id: string): Promise<PipelineRun>;
  retryPipelineRun(id: string, idempotencyKey: string): Promise<PipelineRun>;
  listAuditLogs(filter: { action?: string; cursor?: string }): Promise<AuditLogPage>;
  getConfigRevision(id: string): Promise<ConfigRevision>;
}

// Throws ApiError with the API's message ({ error: { message } }) for unsuccessful responses.
async function read<T>(what: string, res: Response, ok: number = 200): Promise<T> {
  if (res.status === ok) return (await res.json()) as T;
  let message = `${what} failed: ${res.status}`;
  try {
    const body = (await res.json()) as { error?: { message?: string } };
    if (body.error?.message) message = `${message} (${body.error.message})`;
  } catch {
    // Not JSON; keep the status only.
  }
  throw new ApiError(res.status, message);
}

// Query values must be strings; undefined ones are left out.
const query = (values: Record<string, string | number | undefined>) =>
  Object.fromEntries(
    Object.entries(values)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => [k, String(v)]),
  );

export const createConsoleApi = (api: Api): ConsoleApi => {
  const v1 = api.api.v1;
  return {
    me: async () => read("GET /me", await v1.me.$get()),
    listJobs: async () => (await read<{ items: Job[] }>("GET /jobs", await v1.jobs.$get())).items,
    getJob: async (name) =>
      read(`GET /jobs/${name}`, await v1.jobs[":name"].$get({ param: { name } })),
    listPipelines: async () =>
      (await read<{ items: Pipeline[] }>("GET /pipelines", await v1.pipelines.$get())).items,
    getPipeline: async (name) =>
      read(`GET /pipelines/${name}`, await v1.pipelines[":name"].$get({ param: { name } })),
    listExecutions: async (filter) =>
      read(
        "GET /executions",
        await v1.executions.$get({ query: query(filter) as Record<string, string> }),
      ),
    getExecution: async (id) =>
      read(`GET /executions/${id}`, await v1.executions[":id"].$get({ param: { id } })),
    getLogs: async (id, q) =>
      read(
        `GET /executions/${id}/logs`,
        await v1.executions[":id"].logs.$get({
          param: { id },
          query: query(q) as Record<string, string>,
        }),
      ),
    listPipelineRuns: async (filter) =>
      read(
        "GET /pipeline-runs",
        await v1["pipeline-runs"].$get({ query: query(filter) as Record<string, string> }),
      ),
    getPipelineRun: async (id) =>
      read(`GET /pipeline-runs/${id}`, await v1["pipeline-runs"][":id"].$get({ param: { id } })),
    runJob: async (name, override, idempotencyKey) =>
      read(
        `POST /jobs/${name}/runs`,
        await v1.jobs[":name"].runs.$post({
          param: { name },
          header: { "idempotency-key": idempotencyKey },
          json: override,
        }),
        202,
      ),
    runPipeline: async (name, override, idempotencyKey) =>
      read(
        `POST /pipelines/${name}/runs`,
        await v1.pipelines[":name"].runs.$post({
          param: { name },
          header: { "idempotency-key": idempotencyKey },
          json: override,
        }),
        202,
      ),
    stopExecution: async (id) =>
      read(
        `POST /executions/${id}/stop`,
        await v1.executions[":id"].stop.$post({ param: { id } }),
        202,
      ),
    listAuditLogs: async (filter) =>
      read(
        "GET /audit-logs",
        await v1["audit-logs"].$get({ query: query(filter) as Record<string, string> }),
      ),
    getConfigRevision: async (id) =>
      read(`GET /config/revisions/${id}`, await v1.config.revisions[":id"].$get({ param: { id } })),
    retryPipelineRun: async (id, idempotencyKey) =>
      read(
        `POST /pipeline-runs/${id}/retry`,
        await v1["pipeline-runs"][":id"].retry.$post({
          param: { id },
          header: { "idempotency-key": idempotencyKey },
        }),
        202,
      ),
    stopPipelineRun: async (id) =>
      read(
        `POST /pipeline-runs/${id}/stop`,
        await v1["pipeline-runs"][":id"].stop.$post({ param: { id } }),
        202,
      ),
  };
};
