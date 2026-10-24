// Builders for the pipeline tests: pipelines inserted straight into the database, shaped like what
// config apply writes, and helpers to finish node executions like the job-runner would.
import { and, eq } from "drizzle-orm";
import type { PipelineNode } from "../../src/config/model.ts";
import type { Db } from "../../src/db/client.ts";
import { executions, pipelineRunNodes, pipelines, schedules } from "../../src/db/schema.ts";
import type { ExecutionStatus } from "../../src/executions/model.ts";

type PipelineInsert = typeof pipelines.$inferInsert;

export const node = (
  id: string,
  dependsOn: string[] = [],
  extra: Partial<PipelineNode> = {},
): PipelineNode => ({ id, job: id, dependsOn, triggerRule: "all_success", input: {}, ...extra });

export async function insertPipeline(
  db: Db,
  name: string,
  nodes: PipelineNode[],
  overrides: Partial<PipelineInsert> = {},
) {
  const [pipeline] = await db
    .insert(pipelines)
    .values({
      name,
      ownerTeam: "platform",
      nodes,
      concurrency: { policy: "allow", max: 1 },
      timeoutSec: 3600,
      manualRun: { overridable: ["input", "timeoutSeconds"] },
      ...overrides,
    })
    .returning();
  return pipeline as typeof pipelines.$inferSelect;
}

export async function insertPipelineSchedule(db: Db, pipelineId: string, input = {}) {
  const [schedule] = await db
    .insert(schedules)
    .values({
      targetType: "pipeline",
      targetId: pipelineId,
      name: "nightly",
      expression: "cron(0 2 * * ? *)",
      timezone: "Asia/Tokyo",
      input,
      schedulerName: `pipeline.x.${pipelineId}`,
    })
    .returning();
  return schedule as typeof schedules.$inferSelect;
}

export const nodeRows = async (db: Db, runId: string) =>
  Object.fromEntries(
    (await db.select().from(pipelineRunNodes).where(eq(pipelineRunNodes.pipelineRunId, runId))).map(
      (n) => [n.nodeId, n],
    ),
  );

export const nodeStatuses = async (db: Db, runId: string) =>
  Object.fromEntries(Object.entries(await nodeRows(db, runId)).map(([id, n]) => [id, n.status]));

export async function nodeExecution(db: Db, runId: string, nodeId: string) {
  const [row] = await db
    .select()
    .from(executions)
    .where(and(eq(executions.pipelineRunId, runId), eq(executions.nodeId, nodeId)));
  return row;
}

// What FinishAttempt (or the orchestrator) records when the node's execution ends.
export async function finishNode(db: Db, runId: string, nodeId: string, status: ExecutionStatus) {
  const row = await nodeExecution(db, runId, nodeId);
  if (!row) throw new Error(`node ${nodeId} has no execution`);
  await db
    .update(executions)
    .set({ status, finishedAt: new Date() })
    .where(eq(executions.id, row.id));
  return row;
}
