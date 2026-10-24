ALTER TABLE "executions" ADD COLUMN "output" jsonb;--> statement-breakpoint
ALTER TABLE "executions" ADD COLUMN "attempts" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "executions" DROP COLUMN "log_ref";--> statement-breakpoint
CREATE INDEX "executions_job_status_idx" ON "executions" USING btree ("job_id","status");
