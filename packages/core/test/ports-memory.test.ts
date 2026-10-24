import { describe, expect, test } from "vitest";
import {
  MemoryEventQueue,
  MemoryLogStore,
  MemorySecretStore,
  MemoryWorkflowEngine,
} from "../src/ports/memory.ts";

describe("MemoryWorkflowEngine", () => {
  test("behaves like Step Functions for names, stops and missing executions", async () => {
    const engine = new MemoryWorkflowEngine("arn:aws:states:r:1:stateMachine:sm");
    const arn = await engine.start("a", { x: 1 });
    expect(arn).toBe("arn:aws:states:r:1:execution:sm:a");
    await expect(engine.start("a", {})).rejects.toThrow("already exists");
    expect(await engine.describe("arn:missing")).toBeNull();
    await expect(engine.stop("arn:missing", "c")).rejects.toThrow("does not exist");
    expect(() => engine.finish("arn:missing", "FAILED")).toThrow("does not exist");

    engine.finish(arn, "SUCCEEDED");
    await engine.stop(arn, "late");
    expect((await engine.describe(arn))?.status).toBe("SUCCEEDED");
    expect(engine.stopped).toEqual([{ executionArn: arn, cause: "late" }]);

    engine.failNextStart = new Error("throttled");
    await expect(engine.start("b", {})).rejects.toThrow("throttled");
    await expect(engine.start("b", {})).resolves.toContain(":b");
  });
});

test("MemoryLogStore filters by time, stream and quoted terms, and pages", async () => {
  const store = new MemoryLogStore()
    .add("g", { timestamp: 3, message: "c r1", stream: "s1" })
    .add(
      "g",
      { timestamp: 1, message: "a r1", stream: "s1" },
      { timestamp: 2, message: "b", stream: "s2" },
    );
  const all = await store.filter({ logGroup: "g", startTime: 0, limit: 2 });
  expect(all.events.map((e) => e.message)).toEqual(["a r1", "b"]);
  expect(
    await store.filter({
      logGroup: "g",
      startTime: 0,
      limit: 2,
      nextToken: all.nextToken as string,
    }),
  ).toEqual({
    events: [{ timestamp: 3, message: "c r1", stream: "s1" }],
    nextToken: null,
  });
  const filtered = await store.filter({
    logGroup: "g",
    startTime: 2,
    endTime: 3,
    streams: ["s1"],
    pattern: '?"r1"',
    limit: 10,
  });
  expect(filtered.events.map((e) => e.message)).toEqual(["c r1"]);
  expect((await store.filter({ logGroup: "none", startTime: 0, limit: 1 })).events).toEqual([]);
});

test("MemorySecretStore and MemoryEventQueue", async () => {
  const secrets = new MemorySecretStore().add("a", "https://hook");
  expect(await secrets.get("a")).toBe("https://hook");
  await expect(secrets.get("b")).rejects.toThrow("secret b does not exist");
  const queue = new MemoryEventQueue();
  await queue.send([{ n: 1 }]);
  expect(queue.sent).toEqual([{ n: 1 }]);
});
