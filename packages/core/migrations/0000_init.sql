CREATE TYPE "public"."actor_type" AS ENUM('user', 'client', 'ci', 'system');--> statement-breakpoint
CREATE TYPE "public"."execution_status" AS ENUM('PENDING', 'RUNNING', 'SUCCEEDED', 'FAILED', 'TIMED_OUT', 'ABORTED', 'SKIPPED');--> statement-breakpoint
CREATE TYPE "public"."pipeline_node_status" AS ENUM('PENDING', 'RUNNING', 'SUCCEEDED', 'FAILED', 'TIMED_OUT', 'ABORTED', 'SKIPPED', 'UPSTREAM_FAILED');--> statement-breakpoint
CREATE TYPE "public"."runner_type" AS ENUM('lambda', 'ecs');--> statement-breakpoint
CREATE TYPE "public"."schedule_target_type" AS ENUM('job', 'pipeline');--> statement-breakpoint
CREATE TYPE "public"."trigger_type" AS ENUM('scheduled', 'manual', 'pipeline');--> statement-breakpoint
CREATE TABLE "audit_logs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"actor" text NOT NULL,
	"actor_type" "actor_type" NOT NULL,
	"action" text NOT NULL,
	"resource_type" text NOT NULL,
	"resource_id" text,
	"detail" jsonb,
	"at" timestamp with time zone DEFAULT now() NOT NULL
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
	"trigger" "trigger_type" NOT NULL,
	"triggered_by" text NOT NULL,
	"pipeline_run_id" uuid,
	"node_id" text,
	"override" jsonb,
	"sfn_execution_arn" text,
	"status" "execution_status" NOT NULL,
	"job_snapshot" jsonb,
	"error" jsonb,
	"log_ref" jsonb,
	"scheduled_at" timestamp with time zone,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "executions_sfn_execution_arn_unique" UNIQUE("sfn_execution_arn")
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
	"runner" "runner_type" NOT NULL,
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
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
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
	"status" "pipeline_node_status" NOT NULL,
	"execution_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pipeline_run_nodes_pipeline_run_id_node_id_pk" PRIMARY KEY("pipeline_run_id","node_id")
);
--> statement-breakpoint
CREATE TABLE "pipeline_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"pipeline_id" uuid NOT NULL,
	"schedule_id" uuid,
	"trigger" "trigger_type" NOT NULL,
	"triggered_by" text NOT NULL,
	"override" jsonb,
	"status" "execution_status" NOT NULL,
	"pipeline_snapshot" jsonb NOT NULL,
	"scheduled_at" timestamp with time zone,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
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
	"target_type" "schedule_target_type" NOT NULL,
	"target_id" uuid NOT NULL,
	"name" text NOT NULL,
	"expression" text NOT NULL,
	"timezone" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"input" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"start_at" timestamp with time zone,
	"end_at" timestamp with time zone,
	"scheduler_name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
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
ALTER TABLE "pipelines" ADD CONSTRAINT "pipelines_config_revision_id_config_revisions_id_fk" FOREIGN KEY ("config_revision_id") REFERENCES "public"."config_revisions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "audit_logs_at_idx" ON "audit_logs" USING btree ("at");--> statement-breakpoint
CREATE INDEX "executions_job_created_idx" ON "executions" USING btree ("job_id","created_at");--> statement-breakpoint
CREATE INDEX "executions_status_idx" ON "executions" USING btree ("status");--> statement-breakpoint
CREATE INDEX "executions_pipeline_run_idx" ON "executions" USING btree ("pipeline_run_id");--> statement-breakpoint
CREATE UNIQUE INDEX "jobs_name_active_uq" ON "jobs" USING btree ("name") WHERE "jobs"."deleted_at" is null;--> statement-breakpoint
CREATE INDEX "pipeline_runs_pipeline_created_idx" ON "pipeline_runs" USING btree ("pipeline_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "pipelines_name_active_uq" ON "pipelines" USING btree ("name") WHERE "pipelines"."deleted_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "schedules_target_name_uq" ON "schedules" USING btree ("target_type","target_id","name");--> statement-breakpoint
CREATE UNIQUE INDEX "schedules_scheduler_name_uq" ON "schedules" USING btree ("scheduler_name");