import { describe, expect, it } from "vitest";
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
    expect(createQueryClient().getDefaultOptions().queries?.retry).toBe(shouldRetry);
  });
});
