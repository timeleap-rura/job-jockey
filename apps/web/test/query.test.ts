import { describe, expect, it, vi } from "vitest";
import { ApiError, createQueryClient, shouldRetry } from "../src/query.ts";

describe("shouldRetry", () => {
  it("never retries client errors", () => {
    expect(shouldRetry(0, new ApiError(401, "x"))).toBe(false);
    expect(shouldRetry(0, new ApiError(403, "x"))).toBe(false);
    expect(shouldRetry(0, new ApiError(499, "x"))).toBe(false);
  });

  it("retries server and network errors up to three times", () => {
    expect(shouldRetry(0, new ApiError(500, "x"))).toBe(true);
    expect(shouldRetry(2, new ApiError(503, "x"))).toBe(true);
    expect(shouldRetry(3, new ApiError(503, "x"))).toBe(false);
    expect(shouldRetry(0, new TypeError("Failed to fetch"))).toBe(true);
  });

  it("is the default for queries", () => {
    const client = createQueryClient({ onUnauthorized: () => {} });
    expect(client.getDefaultOptions().queries?.retry).toBe(shouldRetry);
  });
});

describe("createQueryClient", () => {
  const fail = async (error: unknown) => {
    const onUnauthorized = vi.fn();
    const client = createQueryClient({ onUnauthorized });
    await client
      .fetchQuery({
        queryKey: ["x"],
        queryFn: () => Promise.reject(error),
        retry: false,
      })
      .catch(() => {});
    return onUnauthorized;
  };

  it("asks for a new sign-in when the API rejects the session", async () => {
    expect(await fail(new ApiError(401, "x"))).toHaveBeenCalledOnce();
  });

  it("does not for other errors", async () => {
    expect(await fail(new ApiError(403, "x"))).not.toHaveBeenCalled();
    expect(await fail(new Error("network"))).not.toHaveBeenCalled();
  });
});
