import { afterAll, beforeAll, expect, test } from "vitest";
import type { Db } from "../src/db/client.ts";
import { uuidv7 } from "../src/db/uuid.ts";
import { createTestDb } from "../src/testing/db.ts";
import { insertExecution, insertJob } from "./support/executions.ts";

let db: Db;
let close: () => Promise<void>;

beforeAll(async () => {
  ({ db, close } = await createTestDb());
});
afterAll(async () => {
  await close();
});

const v7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const unixMs = (id: string) => Number.parseInt(id.replaceAll("-", "").slice(0, 12), 16);

test("rows get UUIDv7 ids by default, ordered by creation time", async () => {
  const before = Date.now();
  const job = await insertJob(db, "ingest");
  const first = await insertExecution(db, job.id);
  await new Promise((r) => setTimeout(r, 2));
  const second = await insertExecution(db, job.id);
  const after = Date.now();
  for (const id of [job.id, first.id, second.id]) {
    expect(id).toMatch(v7);
    expect(unixMs(id)).toBeGreaterThanOrEqual(before);
    expect(unixMs(id)).toBeLessThanOrEqual(after);
  }
  expect(first.id < second.id).toBe(true);
});

test("ids made in the same millisecond stay in order", () => {
  // Later than any id made so far (a clock that goes back keeps the last time).
  const at = Date.now() + 86_400_000;
  const ids = Array.from({ length: 5000 }, () => uuidv7(at));
  for (const id of ids) expect(id).toMatch(v7);
  expect([...ids].sort()).toEqual(ids);
  expect(new Set(ids).size).toBe(ids.length);
  // Past 4096 in one millisecond, the next one is borrowed.
  expect(unixMs(ids[0] as string)).toBe(at);
  expect(unixMs(ids.at(-1) as string)).toBe(at + 1);
});
