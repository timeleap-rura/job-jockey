import type { ExecutionServiceDeps } from "@job-jockey/core/executions";
import { ExecutionServiceError } from "@job-jockey/core/executions";
import type { ScheduleActivationDeps } from "@job-jockey/core/schedules";
import {
  AuditService,
  ExecutionService,
  JobService,
  MeService,
  PipelineService,
} from "@job-jockey/proto";
import { Hono } from "hono";
import type { AccessTokenVerifier, AuthEnv } from "./auth.ts";
import { errorResponse, mountService, rpcErrorHandler } from "./rpc.ts";
import { createServices } from "./services.ts";
import { requestSpan } from "./telemetry.ts";

export type { AccessTokenVerifier };

export interface AppDeps {
  verifier: AccessTokenVerifier;
  // Created on first use, so that routes without the database (health, /me) work without it.
  executions: () => ExecutionServiceDeps;
  // Activating schedules, which updates them in EventBridge Scheduler. Created on first use too.
  schedules: () => ScheduleActivationDeps;
  // How long executions and pipeline runs stay in the database (the retention Lambda). Missing ones
  // created before that answer 410 (archived) instead of 404. Always 404 when not given.
  executionRetentionDays?: number;
}

const STATUS_BY_CODE = { invalid: 400, not_found: 404, conflict: 409, unavailable: 503 } as const;

// The RPCs of packages/proto under /api/v1, plus a health check for the load balancer.
export const createApp = ({ verifier, executions, schedules, executionRetentionDays }: AppDeps) => {
  const app = new Hono<AuthEnv>().basePath("/api/v1");
  app.use(requestSpan);
  app.onError(
    rpcErrorHandler((err) =>
      err instanceof ExecutionServiceError
        ? { status: STATUS_BY_CODE[err.code], message: err.message }
        : undefined,
    ),
  );
  app.notFound((c) => errorResponse(c, 404, "not found"));
  app.get("/health", (c) => c.json({ status: "ok" }));

  const services = createServices(executions, schedules, executionRetentionDays);
  mountService(app, verifier, MeService, services.me);
  mountService(app, verifier, JobService, services.jobs);
  mountService(app, verifier, ExecutionService, services.executions);
  mountService(app, verifier, PipelineService, services.pipelines);
  mountService(app, verifier, AuditService, services.audit);
  return app;
};
