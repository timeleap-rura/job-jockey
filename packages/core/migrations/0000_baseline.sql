CREATE TABLE "audit_logs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"actor" text NOT NULL,
	"actor_type" text NOT NULL,
	"action" text NOT NULL,
	"resource_type" text NOT NULL,
	"resource_id" text,
	"detail" jsonb,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "audit_logs_actor_type_check" CHECK ("audit_logs"."actor_type" in ('user', 'client', 'ci', 'system'))
);
--> statement-breakpoint
CREATE TABLE "config_revisions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"git_sha" text NOT NULL,
	"applied_by" text NOT NULL,
	"applied_at" timestamp with time zone DEFAULT now() NOT NULL,
	"diff" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "executions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"job_id" uuid NOT NULL,
	"schedule_id" uuid,
	"trigger" text NOT NULL,
	"triggered_by" text NOT NULL,
	"pipeline_run_id" uuid,
	"node_id" text,
	"override" jsonb,
	"sfn_execution_arn" text,
	"status" text NOT NULL,
	"job_snapshot" jsonb,
	"error" jsonb,
	"output" jsonb,
	"attempts" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"scheduled_at" timestamp with time zone,
	"queued_at" timestamp with time zone,
	"notified_at" timestamp with time zone,
	"long_running_notified" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "executions_sfn_execution_arn_unique" UNIQUE("sfn_execution_arn"),
	CONSTRAINT "executions_trigger_check" CHECK ("executions"."trigger" in ('scheduled', 'manual', 'pipeline')),
	CONSTRAINT "executions_status_check" CHECK ("executions"."status" in ('PENDING', 'RUNNING', 'SUCCEEDED', 'FAILED', 'TIMED_OUT', 'ABORTED', 'SKIPPED'))
);
--> statement-breakpoint
CREATE TABLE "idempotency_keys" (
	"principal" text NOT NULL,
	"key" text NOT NULL,
	"request_hash" text NOT NULL,
	"response" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "idempotency_keys_principal_key_pk" PRIMARY KEY("principal","key")
);
--> statement-breakpoint
CREATE TABLE "jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"owner_team" text NOT NULL,
	"runner" text NOT NULL,
	"target" jsonb NOT NULL,
	"default_input" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"timeout_sec" integer NOT NULL,
	"retry" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"concurrency" jsonb NOT NULL,
	"notifications" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"log_config" jsonb,
	"manual_run" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"config_revision_id" uuid,
	"deleted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "jobs_runner_check" CHECK ("jobs"."runner" in ('lambda', 'ecs'))
);
--> statement-breakpoint
CREATE TABLE "locks" (
	"name" text PRIMARY KEY NOT NULL
);
--> statement-breakpoint
CREATE TABLE "notification_destinations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"type" text NOT NULL,
	"secret_name" text NOT NULL,
	"channel_label" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "notification_destinations_name_unique" UNIQUE("name")
);
--> statement-breakpoint
CREATE TABLE "pipeline_run_nodes" (
	"pipeline_run_id" uuid NOT NULL,
	"node_id" text NOT NULL,
	"status" text NOT NULL,
	"execution_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pipeline_run_nodes_pipeline_run_id_node_id_pk" PRIMARY KEY("pipeline_run_id","node_id"),
	CONSTRAINT "pipeline_run_nodes_status_check" CHECK ("pipeline_run_nodes"."status" in ('PENDING', 'RUNNING', 'SUCCEEDED', 'FAILED', 'TIMED_OUT', 'ABORTED', 'SKIPPED', 'UPSTREAM_FAILED'))
);
--> statement-breakpoint
CREATE TABLE "pipeline_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"pipeline_id" uuid NOT NULL,
	"schedule_id" uuid,
	"trigger" text NOT NULL,
	"triggered_by" text NOT NULL,
	"override" jsonb,
	"status" text NOT NULL,
	"pipeline_snapshot" jsonb NOT NULL,
	"retry_of" uuid,
	"error" jsonb,
	"notified_at" timestamp with time zone,
	"long_running_notified" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"scheduled_at" timestamp with time zone,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pipeline_runs_trigger_check" CHECK ("pipeline_runs"."trigger" in ('scheduled', 'manual', 'pipeline')),
	CONSTRAINT "pipeline_runs_status_check" CHECK ("pipeline_runs"."status" in ('PENDING', 'RUNNING', 'SUCCEEDED', 'FAILED', 'TIMED_OUT', 'ABORTED', 'SKIPPED'))
);
--> statement-breakpoint
CREATE TABLE "pipelines" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"owner_team" text NOT NULL,
	"nodes" jsonb NOT NULL,
	"concurrency" jsonb NOT NULL,
	"timeout_sec" integer NOT NULL,
	"notifications" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"manual_run" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"config_revision_id" uuid,
	"deleted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "schedules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"target_type" text NOT NULL,
	"target_id" uuid NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"expression" text NOT NULL,
	"timezone" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"input" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"start_at" timestamp with time zone,
	"end_at" timestamp with time zone,
	"scheduler_name" text NOT NULL,
	"deleted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "schedules_target_type_check" CHECK ("schedules"."target_type" in ('job', 'pipeline'))
);
--> statement-breakpoint
ALTER TABLE "executions" ADD CONSTRAINT "executions_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "executions" ADD CONSTRAINT "executions_schedule_id_schedules_id_fk" FOREIGN KEY ("schedule_id") REFERENCES "public"."schedules"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "executions" ADD CONSTRAINT "executions_pipeline_run_id_pipeline_runs_id_fk" FOREIGN KEY ("pipeline_run_id") REFERENCES "public"."pipeline_runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_config_revision_id_config_revisions_id_fk" FOREIGN KEY ("config_revision_id") REFERENCES "public"."config_revisions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pipeline_run_nodes" ADD CONSTRAINT "pipeline_run_nodes_pipeline_run_id_pipeline_runs_id_fk" FOREIGN KEY ("pipeline_run_id") REFERENCES "public"."pipeline_runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pipeline_run_nodes" ADD CONSTRAINT "pipeline_run_nodes_execution_id_executions_id_fk" FOREIGN KEY ("execution_id") REFERENCES "public"."executions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pipeline_runs" ADD CONSTRAINT "pipeline_runs_pipeline_id_pipelines_id_fk" FOREIGN KEY ("pipeline_id") REFERENCES "public"."pipelines"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pipeline_runs" ADD CONSTRAINT "pipeline_runs_schedule_id_schedules_id_fk" FOREIGN KEY ("schedule_id") REFERENCES "public"."schedules"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pipeline_runs" ADD CONSTRAINT "pipeline_runs_retry_of_pipeline_runs_id_fk" FOREIGN KEY ("retry_of") REFERENCES "public"."pipeline_runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pipelines" ADD CONSTRAINT "pipelines_config_revision_id_config_revisions_id_fk" FOREIGN KEY ("config_revision_id") REFERENCES "public"."config_revisions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "audit_logs_at_idx" ON "audit_logs" USING btree ("at");--> statement-breakpoint
CREATE INDEX "executions_job_created_idx" ON "executions" USING btree ("job_id","created_at");--> statement-breakpoint
CREATE INDEX "executions_status_idx" ON "executions" USING btree ("status");--> statement-breakpoint
CREATE INDEX "executions_job_status_idx" ON "executions" USING btree ("job_id","status");--> statement-breakpoint
CREATE INDEX "executions_pipeline_run_idx" ON "executions" USING btree ("pipeline_run_id");--> statement-breakpoint
CREATE INDEX "executions_unnotified_idx" ON "executions" USING btree ("finished_at") WHERE "executions"."notified_at" is null and "executions"."finished_at" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "jobs_name_active_uq" ON "jobs" USING btree ("name") WHERE "jobs"."deleted_at" is null;--> statement-breakpoint
CREATE INDEX "pipeline_runs_pipeline_created_idx" ON "pipeline_runs" USING btree ("pipeline_id","created_at");--> statement-breakpoint
CREATE INDEX "pipeline_runs_pipeline_status_idx" ON "pipeline_runs" USING btree ("pipeline_id","status");--> statement-breakpoint
CREATE INDEX "pipeline_runs_status_idx" ON "pipeline_runs" USING btree ("status");--> statement-breakpoint
CREATE INDEX "pipeline_runs_unnotified_idx" ON "pipeline_runs" USING btree ("finished_at") WHERE "pipeline_runs"."notified_at" is null and "pipeline_runs"."finished_at" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "pipeline_runs_schedule_time_uq" ON "pipeline_runs" USING btree ("schedule_id","scheduled_at") WHERE "pipeline_runs"."schedule_id" is not null and "pipeline_runs"."scheduled_at" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "pipelines_name_active_uq" ON "pipelines" USING btree ("name") WHERE "pipelines"."deleted_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "schedules_target_name_active_uq" ON "schedules" USING btree ("target_type","target_id","name") WHERE "schedules"."deleted_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "schedules_scheduler_name_active_uq" ON "schedules" USING btree ("scheduler_name") WHERE "schedules"."deleted_at" is null;--> statement-breakpoint
-- config/repository.ts lockForApply
INSERT INTO "locks" ("name") VALUES ('config-apply');
