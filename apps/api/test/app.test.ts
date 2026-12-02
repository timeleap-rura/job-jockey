import { Permission, Role } from "@job-jockey/proto";
import type { CognitoAccessTokenPayload } from "aws-jwt-verify/jwt-model";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.ts";
import { clientsFor, failure } from "./support.ts";

const baseClaims = {
  sub: "sub-1",
  client_id: "spa-client",
  iss: "https://cognito-idp.ap-northeast-1.amazonaws.com/pool",
  exp: 0,
  iat: 0,
  auth_time: 0,
  jti: "jti",
  origin_jti: "ojti",
  token_use: "access",
  version: 2,
  scope: "openid email",
} as unknown as CognitoAccessTokenPayload;

const tokens: Record<string, CognitoAccessTokenPayload> = {
  operator: {
    ...baseClaims,
    username: "google_alice",
    roles: ["operator"],
    email: "alice@example.com",
  },
  nobody: { ...baseClaims, username: "google_bob", roles: ["not-a-role"] },
  m2m: {
    ...baseClaims,
    client_id: "ci",
    sub: "ci",
    scope: "job-jockey/read job-jockey/execute",
  },
};

// These routes never touch the database.
const executions = () => {
  throw new Error("not used");
};

const app = createApp({
  executions,
  schedules: executions,
  verifier: {
    verify: async (token) => {
      const claims = tokens[token];
      if (!claims) throw new Error("invalid");
      return claims;
    },
  },
});

const get = (path: string, token?: string) =>
  app.request(path, { headers: token ? { authorization: `Bearer ${token}` } : {} });

describe("api", () => {
  it("serves health without auth", async () => {
    const res = await get("/api/v1/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok" });
  });

  it("rejects missing and invalid tokens", async () => {
    await failure(clientsFor(app).me.getMe(), 401);
    await failure(clientsFor(app, "forged").me.getMe(), 401);
  });

  it("maps user roles to permissions", async () => {
    const { me } = await clientsFor(app, "operator").me.getMe();
    expect(me?.principal).toEqual({
      case: "user",
      value: expect.objectContaining({
        id: "sub-1",
        username: "google_alice",
        email: "alice@example.com",
        roles: [Role.OPERATOR],
        permissions: [Permission.READ, Permission.EXECUTE],
      }),
    });
  });

  it("forbids users without a known role", async () => {
    await failure(clientsFor(app, "nobody").me.getMe(), 403);
  });

  it("maps M2M scopes to permissions", async () => {
    const res = await get("/api/v1/me", "m2m");
    expect(await res.json()).toEqual({
      me: { client: { id: "ci", permissions: ["PERMISSION_READ", "PERMISSION_EXECUTE"] } },
    });
  });

  it("returns 404 for unknown routes", async () => {
    const res = await get("/api/v1/nope", "operator");
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ message: "not found" });
  });

  it("hides unexpected errors behind a generic 500", async () => {
    // createApp applies basePath("/api/v1"), so "/boom" is served at /api/v1/boom.
    const failing = createApp({
      executions,
      schedules: executions,
      verifier: {
        verify: async () => {
          throw new Error("unreachable");
        },
      },
    });
    failing.get("/boom", () => {
      throw new Error("secret detail");
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await failing.request("/api/v1/boom");
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ message: "internal server error" });
    expect(error).toHaveBeenCalled();
  });
});
