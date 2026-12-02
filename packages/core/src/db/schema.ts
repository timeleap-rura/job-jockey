import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { uuidv7 } from "./uuid.ts";

const timestamps = {
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
};

// UUIDv7 made by the application (Aurora DSQL has no uuidv7()). The database default only covers
// rows inserted by hand.
const id = () =>
  uuid("id")
    .primaryKey()
    .default(sql`gen_random_uuid()`)
    .$defaultFn(() => uuidv7());

// Aurora DSQL has no enum types (CREATE TYPE), so these are text columns with a CHECK constraint.
export const runnerTypes = ["lambda", "ecs"] as const;
export const scheduleTargetTypes = ["job", "pipeline"] as const;
export const triggerTypes = ["scheduled", "manual", "pipeline"] as const;
export const actorTypes = ["user", "client", "ci", "system"] as const;
export const executionStatuses = [
  "PENDING",
  "RUNNING",
  "SUCCEEDED",
  "FAILED",
  "TIMED_OUT",
  "ABORTED",
  "SKIPPED",
] as const;
export const pipelineNodeStatuses = [...executionStatuses, "UPSTREAM_FAILED"] as const;

const oneOf = (name: string, column: AnyPgColumn, values: readonly string[]) =>
  check(
    name,
    sql`${column} in (${sql.join(
      values.map((v) => sql.raw(`'${v}'`)),
      sql`, `,
    )})`,
  );

export const configRevisions = pgTable("config_revisions", {
  id: id(),
  gitSha: text("git_sha").notNull(),
  appliedBy: text("applied_by").notNull(),
  appliedAt: timestamp("applied_at", { withTimezone: true }).notNull().defaultNow(),
  diff: jsonb("diff").notNull(),
});

export const jobs = pgTable(
  "jobs",
  {
    id: id(),
    name: text("name").notNull(),
    description: text("description"),
    ownerTeam: text("owner_team").notNull(),
    runner: text("runner", { enum: runnerTypes }).notNull(),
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
  (t) => [
    uniqueIndex("jobs_name_active_uq")
      .on(t.name)
      .where(sql`${t.deletedAt} is null`),
    oneOf("jobs_runner_check", t.runner, runnerTypes),
  ],
);

export const pipelines = pgTable(
  "pipelines",
  {
    id: id(),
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
  (t) => [
    uniqueIndex("pipelines_name_active_uq")
      .on(t.name)
      .where(sql`${t.deletedAt} is null`),
  ],
);

export const schedules = pgTable(
  "schedules",
  {
    id: id(),
    targetType: text("target_type", { enum: scheduleTargetTypes }).notNull(),
    targetId: uuid("target_id").notNull(),
    name: text("name").notNull(),
    description: text("description"),
    expression: text("expression").notNull(),
    timezone: text("timezone").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    input: jsonb("input").notNull().default({}),
    startAt: timestamp("start_at", { withTimezone: true }),
    endAt: timestamp("end_at", { withTimezone: true }),
    // { maxMinutes } from config/, when operators may turn the schedule on for a while.
    activation: jsonb("activation"),
    // Until when an operator turned the schedule on (it runs while this is in the future, even when
    // disabled), and who: the only columns of a schedule not written by config apply.
    activeUntil: timestamp("active_until", { withTimezone: true }),
    activatedBy: text("activated_by"),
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
    oneOf("schedules_target_type_check", t.targetType, scheduleTargetTypes),
  ],
);

export const notificationDestinations = pgTable("notification_destinations", {
  id: id(),
  name: text("name").notNull().unique(),
  type: text("type").notNull(),
  secretName: text("secret_name").notNull(),
  channelLabel: text("channel_label"),
  ...timestamps,
});

export const pipelineRuns = pgTable(
  "pipeline_runs",
  {
    id: id(),
    pipelineId: uuid("pipeline_id")
      .notNull()
      .references(() => pipelines.id),
    scheduleId: uuid("schedule_id").references(() => schedules.id),
    trigger: text("trigger", { enum: triggerTypes }).notNull(),
    triggeredBy: text("triggered_by").notNull(),
    override: jsonb("override"),
    status: text("status", { enum: executionStatuses }).notNull(),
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
    oneOf("pipeline_runs_trigger_check", t.trigger, triggerTypes),
    oneOf("pipeline_runs_status_check", t.status, executionStatuses),
  ],
);

export const executions = pgTable(
  "executions",
  {
    id: id(),
    jobId: uuid("job_id")
      .notNull()
      .references(() => jobs.id),
    scheduleId: uuid("schedule_id").references(() => schedules.id),
    trigger: text("trigger", { enum: triggerTypes }).notNull(),
    triggeredBy: text("triggered_by").notNull(),
    pipelineRunId: uuid("pipeline_run_id").references(() => pipelineRuns.id),
    nodeId: text("node_id"),
    override: jsonb("override"),
    sfnExecutionArn: text("sfn_execution_arn").unique(),
    status: text("status", { enum: executionStatuses }).notNull(),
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
    oneOf("executions_trigger_check", t.trigger, triggerTypes),
    oneOf("executions_status_check", t.status, executionStatuses),
  ],
);

export const pipelineRunNodes = pgTable(
  "pipeline_run_nodes",
  {
    pipelineRunId: uuid("pipeline_run_id")
      .notNull()
      .references(() => pipelineRuns.id),
    nodeId: text("node_id").notNull(),
    status: text("status", { enum: pipelineNodeStatuses }).notNull(),
    executionId: uuid("execution_id").references(() => executions.id),
    ...timestamps,
  },
  (t) => [
    primaryKey({ columns: [t.pipelineRunId, t.nodeId] }),
    oneOf("pipeline_run_nodes_status_check", t.status, pipelineNodeStatuses),
  ],
);

export const auditLogs = pgTable(
  "audit_logs",
  {
    id: id(),
    actor: text("actor").notNull(),
    actorType: text("actor_type", { enum: actorTypes }).notNull(),
    action: text("action").notNull(),
    resourceType: text("resource_type").notNull(),
    resourceId: text("resource_id"),
    detail: jsonb("detail"),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("audit_logs_at_idx").on(t.at),
    oneOf("audit_logs_actor_type_check", t.actorType, actorTypes),
  ],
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

// Rows that transactions select FOR UPDATE to run one at a time (Aurora DSQL has no advisory locks).
// Under optimistic concurrency the later one fails at commit and is retried (db/client.ts). The
// rows are inserted by the migrations.
export const locks = pgTable("locks", {
  name: text("name").primaryKey(),
});
