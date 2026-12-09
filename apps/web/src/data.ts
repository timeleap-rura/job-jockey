// What the console reads and does through the API, as plain functions over the generated clients
// (so screens depend on this interface, and tests can replace it). Screens get the API's messages
// as they are, except log events (milliseconds, to follow with `since`) and the nodes of a run
// (flattened for the graph and the table).
import type { JsonObject } from "@bufbuild/protobuf";
import { type Timestamp, timestampFromMs, timestampMs } from "@bufbuild/protobuf/wkt";
import {
  ApiError,
  type AuditLog,
  AuditService,
  type ConfigRevision,
  createClient,
  type Execution,
  ExecutionService,
  ExecutionStatusSchema,
  enumValue,
  type Job,
  JobService,
  type Me,
  MeService,
  type NodeStatus,
  Permission,
  type Pipeline,
  type PipelineRun,
  PipelineService,
  type Schedule,
  type TransportOptions,
  type TriggerRule,
} from "@job-jockey/proto";
import type { StatusLabel } from "./format.ts";

export type {
  AuditLog,
  ConfigRevision,
  Execution,
  Job,
  Me,
  NodeStatus,
  Pipeline,
  PipelineRun,
  Schedule,
} from "@job-jockey/proto";

export type Page<T> = { items: T[]; nextCursor?: string };
export type LogEvent = { timestamp: number; message: string };
export type LogPage = {
  events: LogEvent[];
  nextToken?: string;
  running: boolean;
  olderToken?: string;
};
// Forwards (from the start, after nextToken, or since a time) or backwards (the tail, or before
// olderToken).
export type LogQuery = { nextToken?: string; since?: number; tail?: boolean; olderToken?: string };

export type RunOverride = { input?: JsonObject; timeoutSeconds?: number };
// The job or pipeline a schedule belongs to.
export type ScheduleOwner = { kind: "job" | "pipeline"; name: string };
// Statuses by their label ("FAILED"), as the addresses of the history pages carry them.
export type ExecutionFilter = {
  job?: string;
  status?: StatusLabel;
  cursor?: string;
  limit?: number;
};
export type PipelineRunFilter = {
  pipeline?: string;
  status?: StatusLabel;
  cursor?: string;
  limit?: number;
};

export interface ConsoleApi {
  me(): Promise<Me>;
  listJobs(): Promise<Job[]>;
  getJob(name: string): Promise<Job>;
  listPipelines(): Promise<Pipeline[]>;
  getPipeline(name: string): Promise<Pipeline>;
  listExecutions(filter: ExecutionFilter): Promise<Page<Execution>>;
  getExecution(id: string): Promise<Execution>;
  getLogs(id: string, query: LogQuery): Promise<LogPage>;
  listPipelineRuns(filter: PipelineRunFilter): Promise<Page<PipelineRun>>;
  getPipelineRun(id: string): Promise<PipelineRun>;
  runJob(name: string, override: RunOverride, idempotencyKey: string): Promise<Execution>;
  runPipeline(name: string, override: RunOverride, idempotencyKey: string): Promise<PipelineRun>;
  stopExecution(id: string): Promise<Execution>;
  stopPipelineRun(id: string): Promise<PipelineRun>;
  retryPipelineRun(id: string, idempotencyKey: string): Promise<PipelineRun>;
  activateSchedule(owner: ScheduleOwner, schedule: string, minutes: number): Promise<Schedule>;
  stopScheduleActivation(owner: ScheduleOwner, schedule: string): Promise<Schedule>;
  listAuditLogs(filter: { action?: string; cursor?: string }): Promise<Page<AuditLog>>;
  getConfigRevision(id: string): Promise<ConfigRevision>;
}

// The principal's permissions, whichever kind it is.
export const permissionsOf = (me: Me): Permission[] => me.principal.value?.permissions ?? [];
export const canExecute = (me: Me) => permissionsOf(me).includes(Permission.EXECUTE);

// A node of a run with its definition alongside, as the graph and the table show it.
export type RunNode = {
  id: string;
  job: string;
  dependsOn: string[];
  triggerRule: TriggerRule;
  status: NodeStatus;
  executionId?: string;
  startedAt?: Timestamp;
  finishedAt?: Timestamp;
};
export const runNodes = (run: PipelineRun): RunNode[] =>
  run.nodes.map((n) => ({
    id: n.node?.id ?? "",
    job: n.node?.job ?? "",
    dependsOn: n.node?.dependsOn ?? [],
    triggerRule: n.node?.triggerRule ?? 0,
    status: n.status,
    executionId: n.executionId,
    startedAt: n.startedAt,
    finishedAt: n.finishedAt,
  }));

// Puts what was being done in front of the API's message, e.g.
// `GET /jobs/x failed: 404 (job "x" does not exist)`.
async function call<T>(what: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof ApiError) {
      throw new ApiError(e.status, `${what} failed: ${e.status} (${e.message})`);
    }
    throw e;
  }
}

// Single-resource responses wrap the resource; the API always sets it.
async function one<R, T>(what: string, fn: () => Promise<R>, pick: (res: R) => T | undefined) {
  const value = pick(await call(what, fn));
  if (value === undefined) throw new ApiError(502, `${what} failed: empty response`);
  return value;
}

const status = (label: StatusLabel | undefined) =>
  label === undefined ? undefined : enumValue(ExecutionStatusSchema, label);

const page = <T>(res: { items: T[]; nextCursor?: string }): Page<T> => ({
  items: res.items,
  ...(res.nextCursor ? { nextCursor: res.nextCursor } : {}),
});

const idempotency = (key: string) => ({ headers: { "idempotency-key": key } });

export const createConsoleApi = (transport: TransportOptions): ConsoleApi => {
  const me = createClient(MeService, transport);
  const jobs = createClient(JobService, transport);
  const executions = createClient(ExecutionService, transport);
  const pipelines = createClient(PipelineService, transport);
  const audit = createClient(AuditService, transport);
  return {
    me: () =>
      one(
        "GET /me",
        () => me.getMe(),
        (r) => r.me,
      ),
    listJobs: () => call("GET /jobs", async () => (await jobs.listJobs()).items),
    getJob: (name) => {
      const what = `GET /jobs/${name}`;
      return one(
        what,
        () => jobs.getJob({ name }),
        (r) => r.job,
      );
    },
    listPipelines: () =>
      call("GET /pipelines", async () => (await pipelines.listPipelines()).items),
    getPipeline: (name) => {
      const what = `GET /pipelines/${name}`;
      return one(
        what,
        () => pipelines.getPipeline({ name }),
        (r) => r.pipeline,
      );
    },
    listExecutions: (filter) =>
      call("GET /executions", async () =>
        page(await executions.listExecutions({ ...filter, status: status(filter.status) })),
      ),
    getExecution: (id) => {
      const what = `GET /executions/${id}`;
      return one(
        what,
        () => executions.getExecution({ id }),
        (r) => r.execution,
      );
    },
    getLogs: (id, { nextToken, since, tail, olderToken }) =>
      call(`GET /executions/${id}/logs`, async () => {
        const res = await executions.getExecutionLogs({
          id,
          nextToken,
          olderToken,
          ...(tail ? { tail } : {}),
          ...(since !== undefined ? { since: timestampFromMs(since) } : {}),
        });
        return {
          events: res.events.map((e) => ({
            timestamp: e.timestamp ? Number(timestampMs(e.timestamp)) : 0,
            message: e.message,
          })),
          ...(res.nextToken ? { nextToken: res.nextToken } : {}),
          running: res.running,
          ...(res.olderToken ? { olderToken: res.olderToken } : {}),
        };
      }),
    listPipelineRuns: (filter) =>
      call("GET /pipeline-runs", async () =>
        page(await pipelines.listPipelineRuns({ ...filter, status: status(filter.status) })),
      ),
    getPipelineRun: (id) => {
      const what = `GET /pipeline-runs/${id}`;
      return one(
        what,
        () => pipelines.getPipelineRun({ id }),
        (r) => r.run,
      );
    },
    runJob: (name, override, key) => {
      const what = `POST /jobs/${name}/runs`;
      return one(
        what,
        () => executions.runJob({ name, ...override }, idempotency(key)),
        (r) => r.execution,
      );
    },
    runPipeline: (name, override, key) => {
      const what = `POST /pipelines/${name}/runs`;
      return one(
        what,
        () => pipelines.runPipeline({ name, ...override }, idempotency(key)),
        (r) => r.run,
      );
    },
    stopExecution: (id) => {
      const what = `POST /executions/${id}/stop`;
      return one(
        what,
        () => executions.stopExecution({ id }),
        (r) => r.execution,
      );
    },
    stopPipelineRun: (id) => {
      const what = `POST /pipeline-runs/${id}/stop`;
      return one(
        what,
        () => pipelines.stopPipelineRun({ id }),
        (r) => r.run,
      );
    },
    retryPipelineRun: (id, key) => {
      const what = `POST /pipeline-runs/${id}/retry`;
      return one(
        what,
        () => pipelines.retryPipelineRun({ id }, idempotency(key)),
        (r) => r.run,
      );
    },
    activateSchedule: ({ kind, name }, schedule, minutes) => {
      const request = { name, schedule, minutes };
      return one(
        `POST /${kind}s/${name}/schedules/${schedule}/activations`,
        (): Promise<{ schedule?: Schedule }> =>
          kind === "job"
            ? jobs.activateJobSchedule(request)
            : pipelines.activatePipelineSchedule(request),
        (r) => r.schedule,
      );
    },
    stopScheduleActivation: ({ kind, name }, schedule) => {
      const request = { name, schedule };
      return one(
        `POST /${kind}s/${name}/schedules/${schedule}/activations/stop`,
        (): Promise<{ schedule?: Schedule }> =>
          kind === "job"
            ? jobs.stopJobScheduleActivation(request)
            : pipelines.stopPipelineScheduleActivation(request),
        (r) => r.schedule,
      );
    },
    listAuditLogs: (filter) =>
      call("GET /audit-logs", async () => page(await audit.listAuditLogs(filter))),
    getConfigRevision: (id) => {
      const what = `GET /config/revisions/${id}`;
      return one(
        what,
        () => audit.getConfigRevision({ id }),
        (r) => r.revision,
      );
    },
  };
};
