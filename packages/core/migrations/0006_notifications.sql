ALTER TABLE "executions" ADD COLUMN "notified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "executions" ADD COLUMN "long_running_notified" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "pipeline_runs" ADD COLUMN "notified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "pipeline_runs" ADD COLUMN "long_running_notified" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
CREATE INDEX "executions_unnotified_idx" ON "executions" USING btree ("finished_at") WHERE "executions"."notified_at" is null and "executions"."finished_at" is not null;--> statement-breakpoint
CREATE INDEX "pipeline_runs_unnotified_idx" ON "pipeline_runs" USING btree ("finished_at") WHERE "pipeline_runs"."notified_at" is null and "pipeline_runs"."finished_at" is not null;--> statement-breakpoint
-- Runs that finished before notifications existed are not notified now.
UPDATE "executions" SET "notified_at" = now() WHERE "finished_at" IS NOT NULL;--> statement-breakpoint
UPDATE "pipeline_runs" SET "notified_at" = now() WHERE "finished_at" IS NOT NULL;
