// OpenAPI schemas of the API's requests and responses.
import { z } from "@hono/zod-openapi";

const jsonObject = z.record(z.string(), z.unknown());

export const ErrorSchema = z.object({ error: z.object({ message: z.string() }) }).openapi("Error");

export const MeSchema = z
  .discriminatedUnion("type", [
    z.object({
      type: z.literal("user"),
      id: z.string(),
      username: z.string(),
      email: z.string().optional(),
      roles: z.array(z.enum(["viewer", "operator"])),
      permissions: z.array(z.enum(["read", "execute"])),
    }),
    z.object({
      type: z.literal("client"),
      id: z.string(),
      permissions: z.array(z.enum(["read", "execute"])),
    }),
  ])
  .openapi("Me");

export const ScheduleSchema = z
  .object({
    targetType: z.enum(["job", "pipeline"]),
    target: z.string(),
    name: z.string(),
    expression: z.string().openapi({ example: "cron(0 9 ? * MON-FRI *)" }),
    timezone: z.string(),
    enabled: z.boolean(),
    input: jsonObject,
    startAt: z.string().nullable(),
    endAt: z.string().nullable(),
  })
  .openapi("Schedule");

export const JobSchema = z
  .object({
    name: z.string(),
    description: z.string().nullable(),
    ownerTeam: z.string(),
    runner: z.enum(["lambda", "ecs"]),
    target: jsonObject,
    input: jsonObject,
    timeoutSeconds: z.number().int(),
    retry: z.object({
      maxAttempts: z.number().int(),
      intervalSeconds: z.number().int(),
      backoffRate: z.number(),
    }),
    concurrency: z.object({
      policy: z.enum(["allow", "skip", "queue"]),
      max: z.number().int(),
      maxWaitSeconds: z.number().int().optional(),
    }),
    notifications: z.array(
      z.object({
        on: z.array(z.string()),
        destination: z.string(),
        longRunningAfterSeconds: z.number().int().optional(),
      }),
    ),
    manualRun: z.object({ overridable: z.array(z.string()) }),
    logGroup: z.string().nullable(),
    schedules: z.array(ScheduleSchema),
    updatedAt: z.string(),
  })
  .openapi("Job");

export const EXECUTION_STATUSES = [
  "PENDING",
  "RUNNING",
  "SUCCEEDED",
  "FAILED",
  "TIMED_OUT",
  "ABORTED",
  "SKIPPED",
] as const;

const ErrorInfoSchema = z.object({ error: z.string(), cause: z.string().nullable() });

export const ExecutionSchema = z
  .object({
    id: z.string(),
    job: z.string(),
    trigger: z.enum(["scheduled", "manual", "pipeline"]),
    triggeredBy: z.string(),
    schedule: z.string().nullable(),
    pipelineRunId: z.string().nullable(),
    nodeId: z.string().nullable(),
    status: z.enum(EXECUTION_STATUSES),
    override: jsonObject.nullable(),
    input: jsonObject.nullable(),
    timeoutSeconds: z.number().int().nullable(),
    error: ErrorInfoSchema.nullable(),
    output: z.unknown(),
    attempts: z.array(
      z.object({
        attempt: z.number().int(),
        status: z.enum(["SUCCEEDED", "FAILED", "TIMED_OUT"]),
        startedAt: z.string(),
        finishedAt: z.string(),
        error: ErrorInfoSchema.nullable(),
        requestId: z.string().nullable(),
        taskArn: z.string().nullable(),
      }),
    ),
    scheduledAt: z.string().nullable(),
    queuedAt: z.string().nullable(),
    startedAt: z.string().nullable(),
    finishedAt: z.string().nullable(),
    createdAt: z.string(),
  })
  .openapi("Execution");

export const ExecutionPageSchema = z
  .object({ items: z.array(ExecutionSchema), nextCursor: z.string().nullable() })
  .openapi("ExecutionPage");

export const LogPageSchema = z
  .object({
    events: z.array(z.object({ timestamp: z.number(), message: z.string() })),
    nextToken: z
      .string()
      .nullable()
      .openapi({ description: "Pass back to read more. null when caught up." }),
    running: z
      .boolean()
      .openapi({ description: "While true, poll again with `since` to follow the logs." }),
  })
  .openapi("LogPage");

export const RunRequestSchema = z
  .strictObject({
    input: jsonObject.optional().openapi({
      description: "Merged over the job's input (shallow). Needs `input` in manualRun.overridable.",
    }),
    timeoutSeconds: z
      .number()
      .int()
      .min(1)
      .max(365 * 24 * 60 * 60)
      .optional()
      .openapi({ description: "Needs `timeoutSeconds` in manualRun.overridable." }),
  })
  .openapi("RunRequest");

const NodeSchema = z.object({
  id: z.string(),
  job: z.string(),
  dependsOn: z.array(z.string()),
  triggerRule: z.enum(["all_success", "all_done", "one_failed"]),
  input: jsonObject,
});

export const PipelineSchema = z
  .object({
    name: z.string(),
    description: z.string().nullable(),
    ownerTeam: z.string(),
    nodes: z.array(NodeSchema),
    timeoutSeconds: z.number().int(),
    concurrency: z.object({
      policy: z.enum(["allow", "skip", "queue"]),
      max: z.number().int(),
      maxWaitSeconds: z.number().int().optional(),
    }),
    notifications: z.array(
      z.object({
        on: z.array(z.string()),
        destination: z.string(),
        longRunningAfterSeconds: z.number().int().optional(),
      }),
    ),
    manualRun: z.object({ overridable: z.array(z.string()) }),
    schedules: z.array(ScheduleSchema),
    updatedAt: z.string(),
  })
  .openapi("Pipeline");

export const NODE_STATUSES = [...EXECUTION_STATUSES, "UPSTREAM_FAILED"] as const;

const pipelineRunFields = {
  id: z.string(),
  pipeline: z.string(),
  trigger: z.enum(["scheduled", "manual", "pipeline"]),
  triggeredBy: z.string(),
  schedule: z.string().nullable(),
  status: z.enum(EXECUTION_STATUSES),
  retryOf: z.string().nullable().openapi({ description: "The run this one retries." }),
  override: jsonObject.nullable(),
  input: jsonObject.openapi({ description: "Merged over each node's input (shallow)." }),
  timeoutSeconds: z.number().int(),
  error: ErrorInfoSchema.nullable(),
  scheduledAt: z.string().nullable(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  createdAt: z.string(),
};

export const PipelineRunSummarySchema = z.object(pipelineRunFields).openapi("PipelineRunSummary");

export const PipelineRunSchema = z
  .object({
    ...pipelineRunFields,
    nodes: z.array(
      NodeSchema.extend({
        status: z.enum(NODE_STATUSES),
        executionId: z.string().nullable(),
        startedAt: z.string().nullable(),
        finishedAt: z.string().nullable(),
      }),
    ),
  })
  .openapi("PipelineRun");

export const PipelineRunPageSchema = z
  .object({ items: z.array(PipelineRunSummarySchema), nextCursor: z.string().nullable() })
  .openapi("PipelineRunPage");

export const PipelineRunRequestSchema = z
  .strictObject({
    input: jsonObject.optional().openapi({
      description:
        "Merged over every node's input (shallow). Needs `input` in manualRun.overridable.",
    }),
    timeoutSeconds: z
      .number()
      .int()
      .min(1)
      .max(365 * 24 * 60 * 60)
      .optional()
      .openapi({
        description: "Of the whole run. Needs `timeoutSeconds` in manualRun.overridable.",
      }),
  })
  .openapi("PipelineRunRequest");

export const AuditLogPageSchema = z
  .object({
    items: z.array(
      z.object({
        id: z.string(),
        at: z.string(),
        actor: z.string().openapi({ example: "user:google_alice" }),
        actorType: z.enum(["user", "client", "ci", "system"]),
        action: z.string().openapi({ example: "execution.start" }),
        resourceType: z.string(),
        resourceId: z.string().nullable(),
        detail: z.unknown(),
      }),
    ),
    nextCursor: z.string().nullable(),
  })
  .openapi("AuditLogPage");

export const ConfigRevisionSchema = z
  .object({
    id: z.string(),
    gitSha: z.string(),
    appliedBy: z.string(),
    appliedAt: z.string(),
    changes: z.array(
      z.object({
        kind: z.enum(["destination", "job", "pipeline", "schedule"]),
        name: z.string(),
        action: z.enum(["create", "update", "delete"]),
        fields: z.array(z.object({ field: z.string(), before: z.unknown(), after: z.unknown() })),
      }),
    ),
  })
  .openapi("ConfigRevision");

export const ConfigRevisionPageSchema = z
  .object({ items: z.array(ConfigRevisionSchema), nextCursor: z.string().nullable() })
  .openapi("ConfigRevisionPage");
