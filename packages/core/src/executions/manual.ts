// Operations from the console and the API: manual runs (with one-shot overrides) and stops
// (docs/design.md §4 "Operations from the console / API").
import { createHash } from "node:crypto";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { canonicalJson } from "../config/plan.ts";
import type { Db } from "../db/client.ts";
import { auditLogs, executions, idempotencyKeys, jobs } from "../db/schema.ts";
import type { LogStore, ResourceInspector, WorkflowEngine } from "../ports/index.ts";
import { ExecutionServiceError } from "./errors.ts";
import { isActive, type RunOverride } from "./model.ts";
import { recordWorkflowOutcome } from "./outcome.ts";
import { type ExecutionView, getExecution } from "./query.ts";

export type ExecutionServiceDeps = {
  db: Db;
  engine: WorkflowEngine;
  logs: LogStore;
  inspector: ResourceInspector;
};

// Who asked: a signed-in user or an M2M client.
export type Actor = { type: "user" | "client"; id: string; name: string };
export const actorLabel = (actor: Actor) => `${actor.type}:${actor.name}`;

export type ManualRunRequest = {
  jobName: string;
  override: RunOverride;
  actor: Actor;
  idempotencyKey?: string;
};

export async function startManualRun(
  deps: ExecutionServiceDeps,
  request: ManualRunRequest,
): Promise<ExecutionView> {
  const { idempotencyKey } = request;
  if (!idempotencyKey) return startRun(deps, request);
  return withIdempotency(
    deps.db,
    request.actor,
    idempotencyKey,
    canonicalJson({ job: request.jobName, override: request.override }),
    () => startRun(deps, request),
    (id) => getExecution(deps.db, id),
  );
}

async function startRun(
  deps: ExecutionServiceDeps,
  { jobName, override, actor }: ManualRunRequest,
): Promise<ExecutionView> {
  const { db, engine } = deps;
  const [job] = await db
    .select()
    .from(jobs)
    .where(and(eq(jobs.name, jobName), isNull(jobs.deletedAt)));
  if (!job) throw new ExecutionServiceError("not_found", `job "${jobName}" does not exist`);

  checkOverride(`job "${jobName}"`, job.manualRun, override);

  const triggeredBy = actorLabel(actor);
  const [row] = await db
    .insert(executions)
    .values({
      jobId: job.id,
      trigger: "manual",
      triggeredBy,
      override: Object.keys(override).length > 0 ? override : null,
      status: "PENDING",
    })
    .returning();
  const execution = row as typeof executions.$inferSelect;

  let executionArn: string;
  try {
    // Named after the execution, so the reconciler can find it even if this process dies here.
    executionArn = await engine.start(execution.id, {
      trigger: "manual",
      executionId: execution.id,
    });
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    await db
      .update(executions)
      .set({
        status: "FAILED",
        error: { error: "Execution.StartFailed", cause: message },
        finishedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(executions.id, execution.id));
    throw new ExecutionServiceError("unavailable", `could not start the job: ${message}`);
  }
  await db
    .update(executions)
    .set({ sfnExecutionArn: executionArn, updatedAt: new Date() })
    .where(and(eq(executions.id, execution.id), isNull(executions.sfnExecutionArn)));
  await db.insert(auditLogs).values({
    actor: triggeredBy,
    actorType: actor.type,
    action: "execution.start",
    resourceType: "execution",
    resourceId: execution.id,
    detail: { job: jobName, override },
  });
  return (await getExecution(db, execution.id)) as ExecutionView;
}

// Only the fields listed in manualRun.overridable may be overridden.
export function checkOverride(what: string, manualRun: unknown, override: RunOverride) {
  const { overridable } = manualRun as { overridable: string[] };
  const notAllowed = Object.keys(override).filter((k) => !overridable.includes(k));
  if (notAllowed.length > 0) {
    throw new ExecutionServiceError(
      "invalid",
      `${what} does not allow overriding ${notAllowed.join(", ")} (manualRun.overridable: [${overridable.join(", ")}])`,
    );
  }
}

export async function stopExecution(
  deps: ExecutionServiceDeps,
  executionId: string,
  actor: Actor,
): Promise<ExecutionView> {
  const { db } = deps;
  const current = await getExecution(db, executionId);
  if (!current)
    throw new ExecutionServiceError("not_found", `execution ${executionId} does not exist`);
  if (!isActive(current.status)) {
    throw new ExecutionServiceError("conflict", `execution is already ${current.status}`);
  }
  await stopWorkflow(deps, executionId, `stopped by ${actorLabel(actor)}`);
  await db.insert(auditLogs).values({
    actor: actorLabel(actor),
    actorType: actor.type,
    action: "execution.stop",
    resourceType: "execution",
    resourceId: executionId,
    detail: { job: current.job },
  });
  return (await getExecution(db, executionId)) as ExecutionView;
}

// Stops the execution's workflow and records it as ABORTED with `cause`, without waiting for the
// status change event. Also used when a pipeline run is stopped or times out.
export async function stopWorkflow(
  deps: { db: Db; engine: WorkflowEngine },
  executionId: string,
  cause: string,
  now: Date = new Date(),
): Promise<void> {
  const { db, engine } = deps;
  const [row] = await db.select().from(executions).where(eq(executions.id, executionId));
  if (!row) return;
  const executionArn = row.sfnExecutionArn ?? engine.executionArnFor(executionId);
  const stopped = { error: "Execution.Stopped", cause };
  const workflow = await engine.describe(executionArn);
  if (workflow) {
    if (workflow.status === "RUNNING") await engine.stop(executionArn, cause);
    const after = await engine.describe(executionArn);
    if (after) await recordWorkflowOutcome(db, after, now);
    // Say who stopped it, also when the event got there first (MiniStack's carries no cause).
    await db
      .update(executions)
      .set({ error: stopped })
      .where(
        and(
          eq(executions.id, executionId),
          eq(executions.status, "ABORTED"),
          isNull(executions.error),
        ),
      );
  } else {
    // Recorded but never started.
    await db
      .update(executions)
      .set({ status: "ABORTED", error: stopped, finishedAt: now, updatedAt: now })
      .where(
        and(eq(executions.id, executionId), inArray(executions.status, ["PENDING", "RUNNING"])),
      );
  }
}

// Idempotency-Key: the same key from the same principal returns the first response instead of
// running again. Reusing a key for a different request is an error. `run` returns what it created;
// `find` looks it up again by id for repeated requests.
export async function withIdempotency<T extends { id: string }>(
  db: Db,
  actor: Actor,
  key: string,
  request: string,
  run: () => Promise<T>,
  find: (id: string) => Promise<T | null>,
): Promise<T> {
  const principal = actorLabel(actor);
  const requestHash = createHash("sha256").update(request).digest("hex");
  const claimed = await db
    .insert(idempotencyKeys)
    .values({ principal, key, requestHash, response: { pending: true } })
    .onConflictDoNothing()
    .returning({ key: idempotencyKeys.key });
  if (claimed.length === 0) {
    const [existing] = await db
      .select()
      .from(idempotencyKeys)
      .where(and(eq(idempotencyKeys.principal, principal), eq(idempotencyKeys.key, key)));
    if (existing && existing.requestHash !== requestHash) {
      throw new ExecutionServiceError(
        "invalid",
        "Idempotency-Key was already used for a different request",
      );
    }
    const response = existing?.response as { id?: string } | undefined;
    const found = response?.id && (await find(response.id));
    if (!found) {
      throw new ExecutionServiceError(
        "conflict",
        "a request with this Idempotency-Key is in progress",
      );
    }
    return found;
  }
  const where = and(eq(idempotencyKeys.principal, principal), eq(idempotencyKeys.key, key));
  try {
    const created = await run();
    await db
      .update(idempotencyKeys)
      .set({ response: { id: created.id } })
      .where(where);
    return created;
  } catch (e) {
    // Nothing ran (or it failed to start), so the client may retry with the same key.
    await db.delete(idempotencyKeys).where(where);
    throw e;
  }
}
