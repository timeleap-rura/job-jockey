import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import type { Permission } from "@job-scheduler/core";
import { getConfigRevision, listAuditLogs, listConfigRevisions } from "@job-scheduler/core/audit";
import {
  type Actor,
  type ExecutionServiceDeps,
  ExecutionServiceError,
  getExecution,
  getExecutionLogs,
  getJob,
  listExecutions,
  listJobs,
  listSchedules,
  startManualRun,
  stopExecution,
} from "@job-scheduler/core/executions";
import {
  getPipeline,
  getPipelineRun,
  listPipelineRuns,
  listPipelines,
  retryPipelineRun,
  startManualPipelineRun,
  stopPipelineRun,
} from "@job-scheduler/core/pipelines";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import {
  type AccessTokenVerifier,
  type AuthEnv,
  authenticate,
  type Principal,
  requirePermission,
} from "./auth.ts";
import {
  AuditLogPageSchema,
  ConfigRevisionPageSchema,
  ConfigRevisionSchema,
  ErrorSchema,
  EXECUTION_STATUSES,
  ExecutionPageSchema,
  ExecutionSchema,
  JobSchema,
  LogPageSchema,
  MeSchema,
  PipelineRunPageSchema,
  PipelineRunRequestSchema,
  PipelineRunSchema,
  PipelineSchema,
  RunRequestSchema,
  ScheduleSchema,
} from "./schemas.ts";

export type { AccessTokenVerifier };

export interface AppDeps {
  verifier: AccessTokenVerifier;
  // Created on first use, so that routes without the database (health, /me) work without it.
  executions: () => ExecutionServiceDeps;
}

const healthRoute = createRoute({
  method: "get",
  path: "/health",
  responses: {
    200: {
      description: "OK",
      content: { "application/json": { schema: z.object({ status: z.literal("ok") }) } },
    },
  },
});

const json = <T extends z.ZodType>(schema: T, description: string) => ({
  description,
  content: { "application/json": { schema } },
});

const errorResponses = {
  400: json(ErrorSchema, "Invalid request"),
  401: json(ErrorSchema, "Unauthenticated"),
  403: json(ErrorSchema, "Forbidden"),
  404: json(ErrorSchema, "Not found"),
} as const;

const STATUS_BY_CODE = { invalid: 400, not_found: 404, conflict: 409, unavailable: 503 } as const;

const actorOf = (principal: Principal): Actor =>
  principal.type === "user"
    ? { type: "user", id: principal.id, name: principal.username }
    : { type: "client", id: principal.id, name: principal.id };

const notFound = (what: string) => new HTTPException(404, { message: `${what} does not exist` });

const idempotencyHeaders = z.object({
  "idempotency-key": z.string().min(1).max(255).optional().openapi({
    description: "Repeating a request with the same key returns the first response.",
  }),
});

const idParam = z.object({ id: z.uuid().openapi({ param: { name: "id", in: "path" } }) });
const nameParam = z.object({ name: z.string().openapi({ param: { name: "name", in: "path" } }) });

export const createApp = ({ verifier, executions }: AppDeps) => {
  // Every non-public route must spread this into its middleware.
  const guard = (permission: Permission) => [authenticate(verifier), requirePermission(permission)];
  const secured = (permission: Permission) => ({
    security: [{ bearer: [] }],
    middleware: guard(permission),
  });

  const meRoute = createRoute({
    method: "get",
    path: "/me",
    ...secured("read"),
    responses: { 200: json(MeSchema, "Authenticated principal"), ...errorResponses },
  });

  const listJobsRoute = createRoute({
    method: "get",
    path: "/jobs",
    ...secured("read"),
    responses: {
      200: json(z.object({ items: z.array(JobSchema) }), "Jobs applied from config/"),
      ...errorResponses,
    },
  });

  const getJobRoute = createRoute({
    method: "get",
    path: "/jobs/{name}",
    ...secured("read"),
    request: { params: nameParam },
    responses: { 200: json(JobSchema, "The job"), ...errorResponses },
  });

  const listSchedulesRoute = createRoute({
    method: "get",
    path: "/schedules",
    ...secured("read"),
    request: {
      query: z.object({
        targetType: z.enum(["job", "pipeline"]).optional(),
        target: z.string().optional(),
      }),
    },
    responses: {
      200: json(z.object({ items: z.array(ScheduleSchema) }), "Schedules"),
      ...errorResponses,
    },
  });

  const runJobRoute = createRoute({
    method: "post",
    path: "/jobs/{name}/runs",
    ...secured("execute"),
    description:
      "Runs the job once. Overrides apply to this run only and must be listed in the job's manualRun.overridable.",
    request: {
      params: nameParam,
      headers: idempotencyHeaders,
      body: { content: { "application/json": { schema: RunRequestSchema } }, required: false },
    },
    responses: {
      202: json(ExecutionSchema, "Started"),
      ...errorResponses,
      409: json(ErrorSchema, "A request with the same Idempotency-Key is in progress"),
      503: json(ErrorSchema, "The job could not be started"),
    },
  });

  const listExecutionsRoute = createRoute({
    method: "get",
    path: "/executions",
    ...secured("read"),
    request: {
      query: z.object({
        job: z.string().optional(),
        status: z.enum(EXECUTION_STATUSES).optional(),
        from: z.iso.datetime({ offset: true }).optional(),
        to: z.iso.datetime({ offset: true }).optional(),
        cursor: z.uuid().optional(),
        limit: z.coerce.number().int().min(1).max(200).default(50),
      }),
    },
    responses: { 200: json(ExecutionPageSchema, "Executions, newest first"), ...errorResponses },
  });

  const getExecutionRoute = createRoute({
    method: "get",
    path: "/executions/{id}",
    ...secured("read"),
    request: { params: idParam },
    responses: { 200: json(ExecutionSchema, "The execution"), ...errorResponses },
  });

  const stopExecutionRoute = createRoute({
    method: "post",
    path: "/executions/{id}/stop",
    ...secured("execute"),
    request: { params: idParam },
    responses: {
      202: json(ExecutionSchema, "Stopped (or finished meanwhile)"),
      ...errorResponses,
      409: json(ErrorSchema, "The execution has already finished"),
    },
  });

  const executionLogsRoute = createRoute({
    method: "get",
    path: "/executions/{id}/logs",
    ...secured("read"),
    request: {
      params: idParam,
      query: z.object({
        nextToken: z.string().optional(),
        since: z.coerce.number().int().min(0).optional().openapi({
          description: "Only events at or after this time (epoch milliseconds).",
        }),
      }),
    },
    responses: { 200: json(LogPageSchema, "Log events in time order"), ...errorResponses },
  });

  const listPipelinesRoute = createRoute({
    method: "get",
    path: "/pipelines",
    ...secured("read"),
    responses: {
      200: json(z.object({ items: z.array(PipelineSchema) }), "Pipelines applied from config/"),
      ...errorResponses,
    },
  });

  const getPipelineRoute = createRoute({
    method: "get",
    path: "/pipelines/{name}",
    ...secured("read"),
    request: { params: nameParam },
    responses: { 200: json(PipelineSchema, "The pipeline"), ...errorResponses },
  });

  const runPipelineRoute = createRoute({
    method: "post",
    path: "/pipelines/{name}/runs",
    ...secured("execute"),
    description:
      "Runs the pipeline once. Overrides apply to this run only and must be listed in the pipeline's manualRun.overridable.",
    request: {
      params: nameParam,
      headers: idempotencyHeaders,
      body: {
        content: { "application/json": { schema: PipelineRunRequestSchema } },
        required: false,
      },
    },
    responses: {
      202: json(PipelineRunSchema, "Started (or SKIPPED by the concurrency policy)"),
      ...errorResponses,
      409: json(ErrorSchema, "A request with the same Idempotency-Key is in progress"),
    },
  });

  const listPipelineRunsRoute = createRoute({
    method: "get",
    path: "/pipeline-runs",
    ...secured("read"),
    request: {
      query: z.object({
        pipeline: z.string().optional(),
        status: z.enum(EXECUTION_STATUSES).optional(),
        cursor: z.uuid().optional(),
        limit: z.coerce.number().int().min(1).max(200).default(50),
      }),
    },
    responses: {
      200: json(PipelineRunPageSchema, "Pipeline runs, newest first"),
      ...errorResponses,
    },
  });

  const getPipelineRunRoute = createRoute({
    method: "get",
    path: "/pipeline-runs/{id}",
    ...secured("read"),
    request: { params: idParam },
    responses: {
      200: json(PipelineRunSchema, "The run, with the status of each node"),
      ...errorResponses,
    },
  });

  const stopPipelineRunRoute = createRoute({
    method: "post",
    path: "/pipeline-runs/{id}/stop",
    ...secured("execute"),
    description: "Stops the running nodes; nodes that have not started will not run.",
    request: { params: idParam },
    responses: {
      202: json(PipelineRunSchema, "Stopped"),
      ...errorResponses,
      409: json(ErrorSchema, "The run has already finished"),
    },
  });

  const retryPipelineRunRoute = createRoute({
    method: "post",
    path: "/pipeline-runs/{id}/retry",
    ...secured("execute"),
    description:
      "Runs a failed, timed out or stopped run again as a new run, except the nodes that succeeded.",
    request: { params: idParam, headers: idempotencyHeaders },
    responses: {
      202: json(PipelineRunSchema, "The new run"),
      ...errorResponses,
      409: json(ErrorSchema, "The run cannot be retried (still running, or succeeded)"),
    },
  });

  const pageQuery = {
    cursor: z.uuid().optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
  };

  const listAuditLogsRoute = createRoute({
    method: "get",
    path: "/audit-logs",
    ...secured("read"),
    description: "Manual runs, stops, retries and config applies, newest first.",
    request: {
      query: z.object({
        action: z.string().optional(),
        actor: z.string().optional(),
        resourceId: z.string().optional(),
        ...pageQuery,
      }),
    },
    responses: { 200: json(AuditLogPageSchema, "Audit log entries"), ...errorResponses },
  });

  const listConfigRevisionsRoute = createRoute({
    method: "get",
    path: "/config/revisions",
    ...secured("read"),
    request: { query: z.object(pageQuery) },
    responses: {
      200: json(ConfigRevisionPageSchema, "Applied config revisions, newest first"),
      ...errorResponses,
    },
  });

  const getConfigRevisionRoute = createRoute({
    method: "get",
    path: "/config/revisions/{id}",
    ...secured("read"),
    request: { params: idParam },
    responses: {
      200: json(ConfigRevisionSchema, "What one config apply changed"),
      ...errorResponses,
    },
  });

  const app = new OpenAPIHono<AuthEnv>({
    // Validation errors in the same shape as every other error.
    defaultHook: (result, c) => {
      if (!result.success) {
        return c.json({ error: { message: z.prettifyError(result.error) } }, 400);
      }
    },
  }).basePath("/api/v1");

  app.onError((err, c) => {
    if (err instanceof HTTPException) {
      return c.json({ error: { message: err.message } }, err.status);
    }
    if (err instanceof ExecutionServiceError) {
      return c.json({ error: { message: err.message } }, STATUS_BY_CODE[err.code]);
    }
    console.error(err);
    return c.json({ error: { message: "internal server error" } }, 500);
  });
  app.notFound((c) => c.json({ error: { message: "not found" } }, 404));

  app.openAPIRegistry.registerComponent("securitySchemes", "bearer", {
    type: "http",
    scheme: "bearer",
    bearerFormat: "JWT",
  });
  app.doc31("/openapi.json", {
    openapi: "3.1.0",
    info: { title: "Job Scheduler API", version: "v1" },
  });

  const principal = (c: Context<AuthEnv>) => c.var.principal;

  const routes = app
    .openapi(healthRoute, (c) => c.json({ status: "ok" as const }, 200))
    .openapi(meRoute, (c) => c.json(principal(c), 200))
    .openapi(listJobsRoute, async (c) => c.json({ items: await listJobs(executions().db) }, 200))
    .openapi(getJobRoute, async (c) => {
      const { name } = c.req.valid("param");
      const job = await getJob(executions().db, name);
      if (!job) throw notFound(`job "${name}"`);
      return c.json(job, 200);
    })
    .openapi(listSchedulesRoute, async (c) =>
      c.json({ items: await listSchedules(executions().db, c.req.valid("query")) }, 200),
    )
    .openapi(runJobRoute, async (c) => {
      const { name } = c.req.valid("param");
      // The body is optional (validated only when sent as JSON); none means no overrides.
      const override = c.req.valid("json");
      const execution = await startManualRun(executions(), {
        jobName: name,
        override,
        actor: actorOf(principal(c)),
        idempotencyKey: c.req.valid("header")["idempotency-key"],
      });
      return c.json(execution, 202);
    })
    .openapi(listExecutionsRoute, async (c) => {
      const { from, to, ...rest } = c.req.valid("query");
      const page = await listExecutions(executions().db, {
        ...rest,
        ...(from ? { from: new Date(from) } : {}),
        ...(to ? { to: new Date(to) } : {}),
      });
      return c.json(page, 200);
    })
    .openapi(getExecutionRoute, async (c) => {
      const { id } = c.req.valid("param");
      const execution = await getExecution(executions().db, id);
      if (!execution) throw notFound(`execution ${id}`);
      return c.json(execution, 200);
    })
    .openapi(stopExecutionRoute, async (c) => {
      const { id } = c.req.valid("param");
      return c.json(await stopExecution(executions(), id, actorOf(principal(c))), 202);
    })
    .openapi(executionLogsRoute, async (c) => {
      const { id } = c.req.valid("param");
      return c.json(await getExecutionLogs(executions(), id, c.req.valid("query")), 200);
    })
    .openapi(listPipelinesRoute, async (c) =>
      c.json({ items: await listPipelines(executions().db) }, 200),
    )
    .openapi(getPipelineRoute, async (c) => {
      const { name } = c.req.valid("param");
      const pipeline = await getPipeline(executions().db, name);
      if (!pipeline) throw notFound(`pipeline "${name}"`);
      return c.json(pipeline, 200);
    })
    .openapi(runPipelineRoute, async (c) => {
      const { name } = c.req.valid("param");
      const run = await startManualPipelineRun(executions(), {
        pipelineName: name,
        override: c.req.valid("json"),
        actor: actorOf(principal(c)),
        idempotencyKey: c.req.valid("header")["idempotency-key"],
      });
      return c.json(run, 202);
    })
    .openapi(listPipelineRunsRoute, async (c) =>
      c.json(await listPipelineRuns(executions().db, c.req.valid("query")), 200),
    )
    .openapi(getPipelineRunRoute, async (c) => {
      const { id } = c.req.valid("param");
      const run = await getPipelineRun(executions().db, id);
      if (!run) throw notFound(`pipeline run ${id}`);
      return c.json(run, 200);
    })
    .openapi(stopPipelineRunRoute, async (c) => {
      const { id } = c.req.valid("param");
      return c.json(await stopPipelineRun(executions(), id, actorOf(principal(c))), 202);
    })
    .openapi(listAuditLogsRoute, async (c) =>
      c.json(await listAuditLogs(executions().db, c.req.valid("query")), 200),
    )
    .openapi(listConfigRevisionsRoute, async (c) =>
      c.json(await listConfigRevisions(executions().db, c.req.valid("query")), 200),
    )
    .openapi(getConfigRevisionRoute, async (c) => {
      const { id } = c.req.valid("param");
      const revision = await getConfigRevision(executions().db, id);
      if (!revision) throw notFound(`config revision ${id}`);
      return c.json(revision, 200);
    })
    .openapi(retryPipelineRunRoute, async (c) => {
      const { id } = c.req.valid("param");
      const run = await retryPipelineRun(executions(), {
        runId: id,
        actor: actorOf(principal(c)),
        idempotencyKey: c.req.valid("header")["idempotency-key"],
      });
      return c.json(run, 202);
    });

  return routes;
};

export type AppType = ReturnType<typeof createApp>;
