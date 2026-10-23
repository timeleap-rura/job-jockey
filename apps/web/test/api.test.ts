import type { UserManager } from "oidc-client-ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApi } from "../src/api.ts";

afterEach(() => vi.unstubAllGlobals());

const capture = () => {
  const fetch = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
    Response.json({ type: "client", id: "x", permissions: [] }),
  );
  vi.stubGlobal("fetch", fetch);
  return fetch;
};

const headersOf = (fetch: ReturnType<typeof capture>) =>
  new Headers(fetch.mock.calls[0]?.[1]?.headers as HeadersInit);

describe("createApi", () => {
  it("sends the signed-in user's access token", async () => {
    const fetch = capture();
    const userManager = { getUser: async () => ({ access_token: "token-1" }) };
    await createApi(userManager as unknown as UserManager).api.v1.me.$get();
    expect(String(fetch.mock.calls[0]?.[0])).toBe(`${window.location.origin}/api/v1/me`);
    expect(headersOf(fetch).get("authorization")).toBe("Bearer token-1");
  });

  it("sends no Authorization header when signed out", async () => {
    const fetch = capture();
    const userManager = { getUser: async () => null };
    await createApi(userManager as unknown as UserManager).api.v1.me.$get();
    expect(headersOf(fetch).has("authorization")).toBe(false);
  });
});
