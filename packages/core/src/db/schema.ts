import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  boolean,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

const timestamps = {
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
};

export const runnerType = pgEnum("runner_type", ["lambda", "ecs"]);
export const scheduleTargetType = pgEnum("schedule_target_type", ["job", "pipeline"]);
export const triggerType = pgEnum("trigger_type", ["scheduled", "manual", "pipeline"]);
export const actorType = pgEnum("actor_type", ["user", "client", "ci", "system"]);
export const executionStatus = pgEnum("execution_status", [
  "PENDING",
  "RUNNING",
  "SUCCEEDED",
  "FAILED",
  "TIMED_OUT",
  "ABORTED",
  "SKIPPED",
]);
export const pipelineNodeStatus = pgEnum("pipeline_node_status", [
  "PENDING",
  "RUNNING",
  "SUCCEEDED",
  "FAILED",
  "TIMED_OUT",
  "ABORTED",
  "SKIPPED",
  "UPSTREAM_FAILED",
]);

export const configRevisions = pgTable("config_revisions", {
  id: uuid("id").primaryKey().default(sql`uuidv7()`),
  gitSha: text("git_sha").notNull(),
  appliedBy: text("applied_by").notNull(),
  appliedAt: timestamp("applied_at", { withTimezone: true }).notNull().defaultNow(),
  diff: jsonb("diff").notNull(),
});

export const jobs = pgTable(
  "jobs",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    name: text("name").notNull(),
    description: text("description"),
    ownerTeam: text("owner_team").notNull(),
    runner: runnerType("runner").notNull(),
    target: jsonb("target").notNull(),
    defaultInput: jsonb("default_input").notNull().default({}),
    timeoutSec: integer("timeout_sec").notNull(),
    retry: jsonb("retry").notNull().default({}),
    concurrency: jsonb("concurrency").notNull(),
    notifications: jsonb("notifications").notNull().default([]),
    logConfig: jsonb("log_config"),
    manualRun: jsonb("manual_run").notNull().default({}),
    configRevisionId: uuid("config_revision_id").references(() => configRevisions.id),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [uniqueIndex("jobs_name_active_uq").on(t.name).where(sql`${t.deletedAt} is null`)],
);

export const pipelines = pgTable(
  "pipelines",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    name: text("name").notNull(),
    description: text("description"),
    ownerTeam: text("owner_team").notNull(),
    nodes: jsonb("nodes").notNull(),
    concurrency: jsonb("concurrency").notNull(),
    timeoutSec: integer("timeout_sec").notNull(),
    notifications: jsonb("notifications").notNull().default([]),
    manualRun: jsonb("manual_run").notNull().default({}),
    configRevisionId: uuid("config_revision_id").references(() => configRevisions.id),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [uniqueIndex("pipelines_name_active_uq").on(t.name).where(sql`${t.deletedAt} is null`)],
);

export const schedules = pgTable(
  "schedules",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    targetType: scheduleTargetType("target_type").notNull(),
    targetId: uuid("target_id").notNull(),
    name: text("name").notNull(),
    description: text("description"),
    expression: text("expression").notNull(),
    timezone: text("timezone").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    input: jsonb("input").notNull().default({}),
    startAt: timestamp("start_at", { withTimezone: true }),
    endAt: timestamp("end_at", { withTimezone: true }),
    schedulerName: text("scheduler_name").notNull(),
    // Removed schedules are kept because executions reference them.
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("schedules_target_name_active_uq")
      .on(t.targetType, t.targetId, t.name)
      .where(sql`${t.deletedAt} is null`),
    uniqueIndex("schedules_scheduler_name_active_uq")
      .on(t.schedulerName)
      .where(sql`${t.deletedAt} is null`),
  ],
);

export const notificationDestinations = pgTable("notification_destinations", {
  id: uuid("id").primaryKey().default(sql`uuidv7()`),
  name: text("name").notNull().unique(),
  type: text("type").notNull(),
  secretName: text("secret_name").notNull(),
  channelLabel: text("channel_label"),
  ...timestamps,
});

export const pipelineRuns = pgTable(
  "pipeline_runs",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    pipelineId: uuid("pipeline_id")
      .notNull()
      .references(() => pipelines.id),
    scheduleId: uuid("schedule_id").references(() => schedules.id),
    trigger: triggerType("trigger").notNull(),
    triggeredBy: text("triggered_by").notNull(),
    override: jsonb("override"),
    status: executionStatus("status").notNull(),
    pipelineSnapshot: jsonb("pipeline_snapshot").notNull(),
    // The run this one retries from its failed nodes (POST /pipeline-runs/{id}/retry).
    retryOf: uuid("retry_of").references((): AnyPgColumn => pipelineRuns.id),
    // Why the run was skipped, stopped or timed out.
    error: jsonb("error"),
    // As for executions.
    notifiedAt: timestamp("notified_at", { withTimezone: true }),
    longRunningNotified: jsonb("long_running_notified").notNull().default([]),
    scheduledAt: timestamp("scheduled_at", { withTimezone: true }),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    index("pipeline_runs_pipeline_created_idx").on(t.pipelineId, t.createdAt),
    // Finding running pipeline runs (concurrency policy, timeouts).
    index("pipeline_runs_pipeline_status_idx").on(t.pipelineId, t.status),
    index("pipeline_runs_status_idx").on(t.status),
    index("pipeline_runs_unnotified_idx")
      .on(t.finishedAt)
      .where(sql`${t.notifiedAt} is null and ${t.finishedAt} is not null`),
    // EventBridge Scheduler delivers at least once; a repeated delivery finds the first run.
    uniqueIndex("pipeline_runs_schedule_time_uq")
      .on(t.scheduleId, t.scheduledAt)
      .where(sql`${t.scheduleId} is not null and ${t.scheduledAt} is not null`),
  ],
);

export const executions = pgTable(
  "executions",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    jobId: uuid("job_id")
      .notNull()
      .references(() => jobs.id),
    scheduleId: uuid("schedule_id").references(() => schedules.id),
    trigger: triggerType("trigger").notNull(),
    triggeredBy: text("triggered_by").notNull(),
    pipelineRunId: uuid("pipeline_run_id").references(() => pipelineRuns.id),
    nodeId: text("node_id"),
    override: jsonb("override"),
    sfnExecutionArn: text("sfn_execution_arn").unique(),
    status: executionStatus("status").notNull(),
    jobSnapshot: jsonb("job_snapshot"),
    error: jsonb("error"),
    // What the job returned (Lambda payload), and each try of the run with what is needed to find
    // its logs (Lambda RequestId / ECS task ARN).
    output: jsonb("output"),
    attempts: jsonb("attempts").notNull().default([]),
    scheduledAt: timestamp("scheduled_at", { withTimezone: true }),
    // Set while the execution waits for a slot (concurrency policy: queue), in arrival order.
    queuedAt: timestamp("queued_at", { withTimezone: true }),
    // When the notifications of its final status were queued (docs/design.md §2.7), and the
    // long_running thresholds (seconds) already notified. Set by whoever claims them first, so each
    // is sent once.
    notifiedAt: timestamp("notified_at", { withTimezone: true }),
    longRunningNotified: jsonb("long_running_notified").notNull().default([]),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    index("executions_job_created_idx").on(t.jobId, t.createdAt),
    index("executions_status_idx").on(t.status),
    // Counting the running executions of a job (concurrency policy).
    index("executions_job_status_idx").on(t.jobId, t.status),
    index("executions_pipeline_run_idx").on(t.pipelineRunId),
    // Finished executions whose notifications are not queued yet.
    index("executions_unnotified_idx")
      .on(t.finishedAt)
      .where(sql`${t.notifiedAt} is null and ${t.finishedAt} is not null`),
  ],
);

export const pipelineRunNodes = pgTable(
  "pipeline_run_nodes",
  {
    pipelineRunId: uuid("pipeline_run_id")
      .notNull()
      .references(() => pipelineRuns.id),
    nodeId: text("node_id").notNull(),
    status: pipelineNodeStatus("status").notNull(),
    executionId: uuid("execution_id").references(() => executions.id),
    ...timestamps,
  },
  (t) => [primaryKey({ columns: [t.pipelineRunId, t.nodeId] })],
);

export const auditLogs = pgTable(
  "audit_logs",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    actor: text("actor").notNull(),
    actorType: actorType("actor_type").notNull(),
    action: text("action").notNull(),
    resourceType: text("resource_type").notNull(),
    resourceId: text("resource_id"),
    detail: jsonb("detail"),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("audit_logs_at_idx").on(t.at)],
);

// Idempotency-Key for manual runs (POST /jobs/{name}/runs, /pipelines/{name}/runs).
export const idempotencyKeys = pgTable(
  "idempotency_keys",
  {
    principal: text("principal").notNull(),
    key: text("key").notNull(),
    requestHash: text("request_hash").notNull(),
    response: jsonb("response").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.principal, t.key] })],
);
