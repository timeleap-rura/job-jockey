// Builders for the execution tests: jobs, schedules and executions inserted straight into the
// database, shaped like what config apply writes.
import type { Db } from "../../src/db/client.ts";
import { executions, jobs, schedules } from "../../src/db/schema.ts";
import { ACCOUNT, functionArn, REGION } from "./config.ts";

export const CLUSTER = `arn:aws:ecs:${REGION}:${ACCOUNT}:cluster/jobs`;
export const TASK_DEFINITION = `arn:aws:ecs:${REGION}:${ACCOUNT}:task-definition/batch:3`;

type JobInsert = typeof jobs.$inferInsert;

export async function insertJob(db: Db, name: string, overrides: Partial<JobInsert> = {}) {
  const [job] = await db
    .insert(jobs)
    .values({
      name,
      ownerTeam: "platform",
      runner: "lambda",
      target: { functionArn: functionArn(name) },
      defaultInput: { from: "job" },
      timeoutSec: 600,
      retry: { maxAttempts: 0, intervalSeconds: 30, backoffRate: 2 },
      concurrency: { policy: "allow", max: 1 },
      manualRun: { overridable: ["input", "timeoutSeconds"] },
      ...overrides,
    })
    .returning();
  return job as typeof jobs.$inferSelect;
}

export const ecsJob = (overrides: Partial<JobInsert> = {}): Partial<JobInsert> => ({
  runner: "ecs",
  target: {
    clusterArn: CLUSTER,
    taskDefinitionArn: TASK_DEFINITION,
    containerName: "app",
    subnets: ["subnet-0a"],
    securityGroups: ["sg-0a"],
    assignPublicIp: false,
  },
  ...overrides,
});

export async function insertSchedule(db: Db, jobId: string, name = "hourly", input = {}) {
  const [schedule] = await db
    .insert(schedules)
    .values({
      targetType: "job",
      targetId: jobId,
      name,
      expression: "rate(1 hour)",
      timezone: "UTC",
      input,
      schedulerName: `job.x.${name}`,
    })
    .returning();
  return schedule as typeof schedules.$inferSelect;
}

export async function insertExecution(
  db: Db,
  jobId: string,
  overrides: Partial<typeof executions.$inferInsert> = {},
) {
  const [execution] = await db
    .insert(executions)
    .values({
      jobId,
      trigger: "manual",
      triggeredBy: "user:alice",
      status: "PENDING",
      ...overrides,
    })
    .returning();
  return execution as typeof executions.$inferSelect;
}

export const sfnArn = (name: string) =>
  `arn:aws:states:${REGION}:${ACCOUNT}:execution:job-runner:${name}`;
