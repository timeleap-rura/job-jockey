// The RPCs of packages/proto, implemented with the services of core.

import type { JsonObject } from "@bufbuild/protobuf";
import { timestampDate, timestampFromMs, timestampMs } from "@bufbuild/protobuf/wkt";
import { getConfigRevision, listAuditLogs, listConfigRevisions } from "@job-jockey/core/audit";
import {
  type Actor,
  type ExecutionStatus as CoreExecutionStatus,
  type ExecutionServiceDeps,
  getExecution,
  getExecutionLogs,
  getJob,
  listExecutions,
  listJobs,
  listSchedules,
  type RunOverride,
  startManualRun,
  stopExecution,
} from "@job-jockey/core/executions";
import {
  getPipeline,
  getPipelineRun,
  listPipelineRuns,
  listPipelines,
  retryPipelineRun,
  startManualPipelineRun,
  stopPipelineRun,
} from "@job-jockey/core/pipelines";
import { wasArchived } from "@job-jockey/core/retention";
import {
  activateSchedule,
  deactivateSchedule,
  type ScheduleActivationDeps,
} from "@job-jockey/core/schedules";
import {
  executionSpanContext,
  linkActiveSpan,
  pipelineRunSpanContext,
} from "@job-jockey/core/telemetry";
import {
  type AuditService,
  type ExecutionService,
  ExecutionStatus,
  ExecutionStatusSchema,
  enumLabel,
  type JobService,
  type MeService,
  type PipelineService,
  ScheduleTargetType,
} from "@job-jockey/proto";
import { HTTPException } from "hono/http-exception";
import type { Principal } from "./auth.ts";
import {
  auditLogOf,
  configRevisionOf,
  executionOf,
  jobOf,
  meOf,
  pipelineOf,
  pipelineRunOf,
  scheduleOf,
} from "./convert.ts";
import type { Impl, RpcContext } from "./rpc.ts";

const actorOf = (principal: Principal): Actor =>
  principal.type === "user"
    ? { type: "user", id: principal.id, name: principal.username }
    : { type: "client", id: principal.id, name: principal.id };

const notFound = (what: string) => new HTTPException(404, { message: `${what} does not exist` });

// 410 for an execution or pipeline run the retention Lambda moved to the archive bucket.
const missing = (what: string, id: string, retentionDays: number | undefined) =>
  retentionDays !== undefined && wasArchived(id, new Date(), retentionDays)
    ? new HTTPException(410, {
        message: `${what} ${id} was archived: it finished more than ${retentionDays} days ago`,
      })
    : notFound(`${what} ${id}`);

// Repeating a request with the same key returns the first response.
const idempotencyKey = ({ headers }: RpcContext) => {
  const key = headers.get("idempotency-key") ?? undefined;
  if (key !== undefined && (key.length === 0 || key.length > 255)) {
    throw new HTTPException(400, { message: "Idempotency-Key must be 1 to 255 characters" });
  }
  return key;
};

// Only the fields that were sent: core rejects overrides the job does not allow.
const overrideOf = (req: { input?: JsonObject; timeoutSeconds?: number }): RunOverride => ({
  ...(req.input ? { input: req.input } : {}),
  ...(req.timeoutSeconds !== undefined ? { timeoutSeconds: req.timeoutSeconds } : {}),
});

const statusFilter = (status: ExecutionStatus) =>
  status === ExecutionStatus.UNSPECIFIED
    ? undefined
    : (enumLabel(ExecutionStatusSchema, status) as CoreExecutionStatus);

const nextCursor = (page: { nextCursor: string | null }) => page.nextCursor ?? undefined;

export function createServices(
  deps: () => ExecutionServiceDeps,
  scheduleDeps: () => ScheduleActivationDeps,
  executionRetentionDays?: number,
) {
  const db = () => deps().db;
  // The schedule of a job or pipeline, as the activation RPCs address it.
  const activation = (targetType: "job" | "pipeline") => ({
    activate: async (
      req: { name: string; schedule: string; minutes: number },
      ctx: RpcContext,
    ) => ({
      schedule: scheduleOf(
        await activateSchedule(scheduleDeps(), {
          targetType,
          target: req.name,
          schedule: req.schedule,
          minutes: req.minutes,
          actor: actorOf(ctx.principal),
        }),
      ),
    }),
    stop: async (req: { name: string; schedule: string }, ctx: RpcContext) => ({
      schedule: scheduleOf(
        await deactivateSchedule(scheduleDeps(), {
          targetType,
          target: req.name,
          schedule: req.schedule,
          actor: actorOf(ctx.principal),
        }),
      ),
    }),
  });
  const jobActivation = activation("job");
  const pipelineActivation = activation("pipeline");

  const me: Impl<typeof MeService> = {
    getMe: (_req, ctx) => ({ me: meOf(ctx.principal) }),
  };

  const jobs: Impl<typeof JobService> = {
    listJobs: async () => ({ items: (await listJobs(db())).map(jobOf) }),
    getJob: async ({ name }) => {
      const job = await getJob(db(), name);
      if (!job) throw notFound(`job "${name}"`);
      return { job: jobOf(job) };
    },
    listSchedules: async ({ targetType, target }) => {
      const schedules = await listSchedules(db(), {
        ...(targetType === ScheduleTargetType.JOB ? { targetType: "job" } : {}),
        ...(targetType === ScheduleTargetType.PIPELINE ? { targetType: "pipeline" } : {}),
        ...(target !== undefined ? { target } : {}),
      });
      return { items: schedules.map(scheduleOf) };
    },
    activateJobSchedule: jobActivation.activate,
    stopJobScheduleActivation: jobActivation.stop,
  };

  const executions: Impl<typeof ExecutionService> = {
    runJob: async (req, ctx) => {
      const execution = await startManualRun(deps(), {
        jobName: req.name,
        override: overrideOf(req),
        actor: actorOf(ctx.principal),
        idempotencyKey: idempotencyKey(ctx),
      });
      linkActiveSpan(executionSpanContext(execution));
      return { execution: executionOf(execution) };
    },
    listExecutions: async (req) => {
      const page = await listExecutions(db(), {
        job: req.job,
        status: statusFilter(req.status),
        from: req.from && timestampDate(req.from),
        to: req.to && timestampDate(req.to),
        cursor: req.cursor,
        limit: req.limit,
      });
      return { items: page.items.map(executionOf), nextCursor: nextCursor(page) };
    },
    getExecution: async ({ id }) => {
      const execution = await getExecution(db(), id);
      if (!execution) throw missing("execution", id, executionRetentionDays);
      return { execution: executionOf(execution) };
    },
    stopExecution: async ({ id }, ctx) => {
      const execution = await stopExecution(deps(), id, actorOf(ctx.principal));
      linkActiveSpan(executionSpanContext(execution));
      return { execution: executionOf(execution) };
    },
    getExecutionLogs: async ({ id, nextToken, since, tail, olderToken }) => {
      const page = await getExecutionLogs(deps(), id, {
        nextToken,
        since: since && Number(timestampMs(since)),
        tail,
        olderToken,
      });
      return {
        events: page.events.map((e) => ({
          timestamp: timestampFromMs(e.timestamp),
          message: e.message,
        })),
        nextToken: page.nextToken ?? undefined,
        running: page.running,
        olderToken: page.olderToken ?? undefined,
      };
    },
  };

  const pipelines: Impl<typeof PipelineService> = {
    listPipelines: async () => ({ items: (await listPipelines(db())).map(pipelineOf) }),
    getPipeline: async ({ name }) => {
      const pipeline = await getPipeline(db(), name);
      if (!pipeline) throw notFound(`pipeline "${name}"`);
      return { pipeline: pipelineOf(pipeline) };
    },
    runPipeline: async (req, ctx) => {
      const run = await startManualPipelineRun(deps(), {
        pipelineName: req.name,
        override: overrideOf(req),
        actor: actorOf(ctx.principal),
        idempotencyKey: idempotencyKey(ctx),
      });
      linkActiveSpan(pipelineRunSpanContext(run.id));
      return { run: pipelineRunOf(run) };
    },
    listPipelineRuns: async (req) => {
      const page = await listPipelineRuns(db(), {
        pipeline: req.pipeline,
        status: statusFilter(req.status),
        cursor: req.cursor,
        limit: req.limit,
      });
      return { items: page.items.map(pipelineRunOf), nextCursor: nextCursor(page) };
    },
    getPipelineRun: async ({ id }) => {
      const run = await getPipelineRun(db(), id);
      if (!run) throw missing("pipeline run", id, executionRetentionDays);
      return { run: pipelineRunOf(run) };
    },
    stopPipelineRun: async ({ id }, ctx) => {
      const run = await stopPipelineRun(deps(), id, actorOf(ctx.principal));
      linkActiveSpan(pipelineRunSpanContext(run.id));
      return { run: pipelineRunOf(run) };
    },
    retryPipelineRun: async ({ id }, ctx) => {
      const run = await retryPipelineRun(deps(), {
        runId: id,
        actor: actorOf(ctx.principal),
        idempotencyKey: idempotencyKey(ctx),
      });
      linkActiveSpan(pipelineRunSpanContext(run.id));
      return { run: pipelineRunOf(run) };
    },
    activatePipelineSchedule: pipelineActivation.activate,
    stopPipelineScheduleActivation: pipelineActivation.stop,
  };

  const audit: Impl<typeof AuditService> = {
    listAuditLogs: async (req) => {
      const page = await listAuditLogs(db(), req);
      return { items: page.items.map(auditLogOf), nextCursor: nextCursor(page) };
    },
    listConfigRevisions: async (req) => {
      const page = await listConfigRevisions(db(), req);
      return { items: page.items.map(configRevisionOf), nextCursor: nextCursor(page) };
    },
    getConfigRevision: async ({ id }) => {
      const revision = await getConfigRevision(db(), id);
      if (!revision) throw notFound(`config revision ${id}`);
      return { revision: configRevisionOf(revision) };
    },
  };

  return { me, jobs, executions, pipelines, audit };
}
