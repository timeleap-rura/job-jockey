// Read models for who did what (audit_logs) and what config apply changed (config_revisions).
import { and, desc, eq, type SQL, sql } from "drizzle-orm";
import type { Change } from "../config/plan.ts";
import type { Db } from "../db/client.ts";
import { auditLogs, configRevisions } from "../db/schema.ts";

export type AuditLogView = {
  id: string;
  at: string;
  actor: string;
  actorType: "user" | "client" | "ci" | "system";
  action: string;
  resourceType: string;
  resourceId: string | null;
  detail: unknown;
};

export type ConfigRevisionView = {
  id: string;
  gitSha: string;
  appliedBy: string;
  appliedAt: string;
  changes: Change[];
};

export type Page<T> = { items: T[]; nextCursor: string | null };

const page = <T extends { id: string }>(rows: T[], limit: number): Page<T> => {
  const items = rows.slice(0, limit);
  return {
    items,
    nextCursor: rows.length > limit ? (items[items.length - 1]?.id ?? null) : null,
  };
};

export async function listAuditLogs(
  db: Db,
  {
    action,
    actor,
    resourceId,
    cursor,
    limit = 50,
  }: { action?: string; actor?: string; resourceId?: string; cursor?: string; limit?: number } = {},
): Promise<Page<AuditLogView>> {
  const conditions: SQL[] = [];
  if (action) conditions.push(eq(auditLogs.action, action));
  if (actor) conditions.push(eq(auditLogs.actor, actor));
  if (resourceId) conditions.push(eq(auditLogs.resourceId, resourceId));
  if (cursor) {
    conditions.push(
      sql`(${auditLogs.at}, ${auditLogs.id}) < (select c.at, c.id from audit_logs c where c.id = ${cursor})`,
    );
  }
  const rows = await db
    .select()
    .from(auditLogs)
    .where(and(...conditions))
    .orderBy(desc(auditLogs.at), desc(auditLogs.id))
    .limit(limit + 1);
  return page(
    rows.map((r) => ({
      id: r.id,
      at: r.at.toISOString(),
      actor: r.actor,
      actorType: r.actorType,
      action: r.action,
      resourceType: r.resourceType,
      resourceId: r.resourceId,
      detail: r.detail ?? null,
    })),
    limit,
  );
}

const revisionView = (r: typeof configRevisions.$inferSelect): ConfigRevisionView => ({
  id: r.id,
  gitSha: r.gitSha,
  appliedBy: r.appliedBy,
  appliedAt: r.appliedAt.toISOString(),
  changes: (r.diff as { changes: Change[] }).changes,
});

export async function listConfigRevisions(
  db: Db,
  { cursor, limit = 50 }: { cursor?: string; limit?: number } = {},
): Promise<Page<ConfigRevisionView>> {
  const rows = await db
    .select()
    .from(configRevisions)
    .where(
      cursor
        ? sql`(${configRevisions.appliedAt}, ${configRevisions.id}) < (select c.applied_at, c.id from config_revisions c where c.id = ${cursor})`
        : undefined,
    )
    .orderBy(desc(configRevisions.appliedAt), desc(configRevisions.id))
    .limit(limit + 1);
  return page(rows.map(revisionView), limit);
}

export async function getConfigRevision(db: Db, id: string): Promise<ConfigRevisionView | null> {
  const [row] = await db.select().from(configRevisions).where(eq(configRevisions.id, id));
  return row ? revisionView(row) : null;
}
