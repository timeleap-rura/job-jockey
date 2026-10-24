ALTER TABLE "pipeline_runs" ADD COLUMN "error" jsonb;--> statement-breakpoint
CREATE INDEX "pipeline_runs_pipeline_status_idx" ON "pipeline_runs" USING btree ("pipeline_id","status");--> statement-breakpoint
CREATE INDEX "pipeline_runs_status_idx" ON "pipeline_runs" USING btree ("status");--> statement-breakpoint
CREATE UNIQUE INDEX "pipeline_runs_schedule_time_uq" ON "pipeline_runs" USING btree ("schedule_id","scheduled_at") WHERE "pipeline_runs"."schedule_id" is not null and "pipeline_runs"."scheduled_at" is not null;