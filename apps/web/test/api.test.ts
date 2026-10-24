import type { UserManager } from "oidc-client-ts";
import { describe, expect, it } from "vitest";
import { createTransport } from "../src/api.ts";

const transportFor = (user: { access_token: string } | null) =>
  createTransport({ getUser: async () => user } as unknown as UserManager);

describe("createTransport", () => {
  it("talks to the same origin, with the signed-in user's access token", async () => {
    const transport = transportFor({ access_token: "token-1" });
    expect(transport.baseUrl).toBe(`${window.location.origin}/api/v1`);
    expect(await transport.headers?.()).toEqual({ authorization: "Bearer token-1" });
  });

  it("sends no Authorization header when signed out", async () => {
    expect(await transportFor(null).headers?.()).toEqual({});
  });
});
