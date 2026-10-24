import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { getConfigRevision, listAuditLogs, listConfigRevisions } from "../src/audit/index.ts";
import type { Db } from "../src/db/client.ts";
import { auditLogs, configRevisions } from "../src/db/schema.ts";
import { createTestDb } from "../src/testing/db.ts";

let db: Db;
let close: () => Promise<void>;

beforeEach(async () => {
  ({ db, close } = await createTestDb());
});
afterEach(async () => {
  await close();
});

const at = (minute: number) => new Date(Date.UTC(2026, 9, 24, 1, minute));

describe("audit logs", () => {
  test("lists entries newest first, filtered and paged", async () => {
    await db.insert(auditLogs).values([
      {
        actor: "user:alice",
        actorType: "user",
        action: "execution.start",
        resourceType: "execution",
        resourceId: "e1",
        detail: { job: "a" },
        at: at(1),
      },
      {
        actor: "client:ci",
        actorType: "client",
        action: "execution.stop",
        resourceType: "execution",
        resourceId: "e1",
        at: at(2),
      },
      {
        actor: "deploy",
        actorType: "ci",
        action: "config.apply",
        resourceType: "config_revision",
        resourceId: "r1",
        detail: { gitSha: "abc" },
        at: at(3),
      },
    ]);
    const all = await listAuditLogs(db);
    expect(all.items.map((e) => e.action)).toEqual([
      "config.apply",
      "execution.stop",
      "execution.start",
    ]);
    expect(all.items[2]).toEqual({
      id: expect.any(String),
      at: at(1).toISOString(),
      actor: "user:alice",
      actorType: "user",
      action: "execution.start",
      resourceType: "execution",
      resourceId: "e1",
      detail: { job: "a" },
    });
    expect(all.items[1]?.detail).toBeNull();
    expect((await listAuditLogs(db, { action: "config.apply" })).items).toHaveLength(1);
    expect((await listAuditLogs(db, { actor: "client:ci" })).items).toHaveLength(1);
    expect((await listAuditLogs(db, { resourceId: "e1" })).items).toHaveLength(2);

    const first = await listAuditLogs(db, { limit: 2 });
    expect(first.nextCursor).toBe(first.items[1]?.id);
    const second = await listAuditLogs(db, { limit: 2, cursor: first.nextCursor as string });
    expect(second).toEqual({ items: [all.items[2]], nextCursor: null });
  });
});

describe("config revisions", () => {
  test("lists and shows what each apply changed", async () => {
    const changes = [{ kind: "job", name: "a", action: "create", fields: [] }];
    const [older] = await db
      .insert(configRevisions)
      .values({ gitSha: "aaa", appliedBy: "deploy", appliedAt: at(1), diff: { changes: [] } })
      .returning();
    const [newer] = await db
      .insert(configRevisions)
      .values({ gitSha: "bbb", appliedBy: "deploy", appliedAt: at(2), diff: { changes } })
      .returning();
    const first = await listConfigRevisions(db, { limit: 1 });
    expect(first).toEqual({
      items: [
        {
          id: newer?.id,
          gitSha: "bbb",
          appliedBy: "deploy",
          appliedAt: at(2).toISOString(),
          changes,
        },
      ],
      nextCursor: newer?.id,
    });
    expect(
      (await listConfigRevisions(db, { cursor: newer?.id as string })).items.map((r) => r.id),
    ).toEqual([older?.id]);
    expect((await listConfigRevisions(db)).items).toHaveLength(2);
    expect((await getConfigRevision(db, older?.id as string))?.gitSha).toBe("aaa");
    expect(await getConfigRevision(db, crypto.randomUUID())).toBeNull();
  });
});
