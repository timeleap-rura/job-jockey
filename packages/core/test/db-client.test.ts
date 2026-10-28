import pg from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createDb,
  createPool,
  type Db,
  dbConfigFromEnv,
  retryOnConflict,
  withConflictRetry,
} from "../src/db/client.ts";

const conflict = () =>
  Object.assign(new Error("change conflicts with another transaction (OC000)"), { code: "40001" });

const noSleep = () => vi.fn(async (_ms: number) => {});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("dbConfigFromEnv", () => {
  it("reads the Aurora DSQL endpoint", () => {
    expect(dbConfigFromEnv({ DSQL_ENDPOINT: "abc.dsql.ap-northeast-1.on.aws" })).toEqual({
      driver: "dsql",
      endpoint: "abc.dsql.ap-northeast-1.on.aws",
    });
  });

  it("prefers a direct PostgreSQL connection when DATABASE_URL is set", () => {
    expect(
      dbConfigFromEnv({ DATABASE_URL: "postgres://localhost/db", DSQL_ENDPOINT: "x" }),
    ).toEqual({ driver: "postgres", url: "postgres://localhost/db" });
  });

  it("fails fast when nothing is set", () => {
    expect(() => dbConfigFromEnv({})).toThrow(/must be set/);
  });
});

describe("retryOnConflict", () => {
  it("retries conflicts, with backoff", async () => {
    const run = vi
      .fn()
      .mockRejectedValueOnce(conflict())
      .mockRejectedValueOnce(conflict())
      .mockResolvedValue("ok");
    const sleep = noSleep();
    await expect(retryOnConflict(run, sleep)).resolves.toBe("ok");
    expect(run).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
    for (const [ms] of sleep.mock.calls) expect(ms).toBeLessThanOrEqual(1_000);
  });

  it("finds the conflict behind the error drizzle wraps it in", async () => {
    const wrapped = new Error("Failed query: commit", { cause: conflict() });
    const run = vi.fn().mockRejectedValueOnce(wrapped).mockResolvedValue("ok");
    await expect(retryOnConflict(run, noSleep())).resolves.toBe("ok");
  });

  it("gives up after the last try", async () => {
    const run = vi.fn().mockRejectedValue(conflict());
    await expect(retryOnConflict(run, noSleep())).rejects.toMatchObject({ code: "40001" });
    expect(run).toHaveBeenCalledTimes(8);
  });

  it("does not retry other errors", async () => {
    const run = vi.fn().mockRejectedValue(Object.assign(new Error("dup"), { code: "23505" }));
    await expect(retryOnConflict(run, noSleep())).rejects.toThrow("dup");
    expect(run).toHaveBeenCalledOnce();
  });

  it("waits with real timers by default", async () => {
    vi.useFakeTimers();
    try {
      const run = vi.fn().mockRejectedValueOnce(conflict()).mockResolvedValue("ok");
      const result = retryOnConflict(run);
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(result).resolves.toBe("ok");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("withConflictRetry", () => {
  it("runs a conflicting transaction again from the start", async () => {
    const body = vi.fn(async () => "done");
    let tries = 0;
    const db = {
      transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
        const result = await fn({});
        if (++tries === 1) throw conflict();
        return result;
      },
    } as unknown as Db;
    await expect(withConflictRetry(db, noSleep()).transaction(body)).resolves.toBe("done");
    expect(body).toHaveBeenCalledTimes(2);
  });
});

describe("createPool", () => {
  it("connects to Aurora DSQL as admin with an IAM auth token", async () => {
    vi.stubEnv("AWS_ACCESS_KEY_ID", "AKIDEXAMPLE");
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", "secret");
    const endpoint = "abc.dsql.ap-northeast-1.on.aws";
    const pool = createPool({ driver: "dsql", endpoint });
    const options = (pool as unknown as { options: pg.PoolConfig }).options;
    expect(options).toMatchObject({
      host: endpoint,
      port: 5432,
      database: "postgres",
      user: "admin",
      ssl: true,
    });
    expect(options.maxLifetimeSeconds).toBeLessThan(3600);
    const token = await (options.password as () => Promise<string>)();
    expect(token).toMatch(new RegExp(`^${endpoint}/\\?Action=DbConnectAdmin&`));
    expect(token).toContain("X-Amz-Signature=");
    expect(decodeURIComponent(token)).toContain("/ap-northeast-1/dsql/aws4_request");
    await pool.end();
  });

  it("retries statements outside a transaction on conflicts", async () => {
    const query = vi
      .spyOn(pg.Pool.prototype, "query")
      .mockRejectedValueOnce(conflict() as never)
      .mockResolvedValue({ rows: [{ ok: 1 }] } as never);
    const sleep = noSleep();
    const pool = createPool({ driver: "postgres", url: "postgres://localhost:1/db" }, sleep);
    await expect(pool.query("select 1 as ok")).resolves.toEqual({ rows: [{ ok: 1 }] });
    expect(query).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledOnce();
    await pool.end();
  });

  it("survives idle connections being closed by the server", async () => {
    const pool = createPool({ driver: "postgres", url: "postgres://localhost:1/db" });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    // Without a listener, EventEmitter throws on "error".
    pool.emit("error", new Error("terminating connection due to administrator command"));
    expect(log).toHaveBeenCalledWith(
      "idle database connection failed: terminating connection due to administrator command",
    );
    await pool.end();
  });
});

describe("createDb", () => {
  it("builds a node-postgres instance without connecting", () => {
    const db = createDb({ driver: "postgres", url: "postgres://localhost:1/db" });
    expect(db.query.jobs).toBeDefined();
  });
});
