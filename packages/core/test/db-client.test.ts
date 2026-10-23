import { DatabaseResumingException, ExecuteStatementCommand } from "@aws-sdk/client-rds-data";
import { describe, expect, it, vi } from "vitest";
import {
  createDb,
  createRdsDataClient,
  dbConfigFromEnv,
  retryDatabaseResuming,
} from "../src/db/client.ts";

const resuming = () => new DatabaseResumingException({ message: "resuming", $metadata: {} });

const run = (next: (args: unknown) => Promise<unknown>, sleep = vi.fn(async () => {})) => {
  // biome-ignore lint/suspicious/noExplicitAny: middleware plumbing is irrelevant here
  const handler = retryDatabaseResuming(sleep)(next as any, {} as any);
  // biome-ignore lint/suspicious/noExplicitAny: same as above
  return { result: handler({ input: {} } as any), sleep };
};

describe("retryDatabaseResuming", () => {
  it("retries while the cluster is resuming, with backoff", async () => {
    const next = vi
      .fn()
      .mockRejectedValueOnce(resuming())
      .mockRejectedValueOnce(resuming())
      .mockResolvedValue({ output: "ok" });
    const { result, sleep } = run(next);
    await expect(result).resolves.toEqual({ output: "ok" });
    expect(next).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls).toEqual([[1000], [2000]]);
  });

  it("gives up after the last delay", async () => {
    const next = vi.fn().mockRejectedValue(resuming());
    const { result, sleep } = run(next);
    await expect(result).rejects.toBeInstanceOf(DatabaseResumingException);
    expect(sleep).toHaveBeenCalledTimes(6);
    expect(next).toHaveBeenCalledTimes(7);
  });

  it("does not retry other errors", async () => {
    const next = vi.fn().mockRejectedValue(new Error("syntax error"));
    const { result, sleep } = run(next);
    await expect(result).rejects.toThrow("syntax error");
    expect(next).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("is installed on the client", async () => {
    const sleep = vi.fn(async () => {});
    const client = createRdsDataClient(sleep);
    let calls = 0;
    client.middlewareStack.add(
      () => async () => {
        calls++;
        if (calls === 1) throw resuming();
        return { output: { $metadata: {} }, response: {} };
      },
      { step: "initialize", priority: "low", name: "fakeTransport" },
    );
    await client.send(
      new ExecuteStatementCommand({ resourceArn: "arn", secretArn: "arn", sql: "select 1" }),
    );
    expect(calls).toBe(2);
    expect(sleep).toHaveBeenCalledOnce();
  });
});

describe("dbConfigFromEnv", () => {
  it("reads the Data API settings", () => {
    expect(
      dbConfigFromEnv({ DB_CLUSTER_ARN: "cluster", DB_SECRET_ARN: "secret", DB_NAME: "db" }),
    ).toEqual({ resourceArn: "cluster", secretArn: "secret", database: "db" });
  });

  it("fails fast when a setting is missing", () => {
    expect(() => dbConfigFromEnv({ DB_CLUSTER_ARN: "cluster" })).toThrow(/must be set/);
  });
});

describe("createDb", () => {
  it("builds a Drizzle instance bound to the cluster", () => {
    const db = createDb({ resourceArn: "cluster", secretArn: "secret", database: "db" });
    expect(db.query.jobs).toBeDefined();
  });

  it("waits with real timers by default", async () => {
    vi.useFakeTimers();
    try {
      const client = createRdsDataClient();
      let calls = 0;
      client.middlewareStack.add(
        () => async () => {
          if (++calls === 1) throw resuming();
          return { output: { $metadata: {} }, response: {} };
        },
        { step: "initialize", priority: "low", name: "fakeTransport" },
      );
      const sent = client.send(
        new ExecuteStatementCommand({ resourceArn: "arn", secretArn: "arn", sql: "select 1" }),
      );
      await vi.advanceTimersByTimeAsync(1000);
      await sent;
      expect(calls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
