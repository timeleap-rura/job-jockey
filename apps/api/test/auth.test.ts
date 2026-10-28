import type { CognitoAccessTokenPayload } from "aws-jwt-verify/jwt-model";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import {
  type AuthEnv,
  authenticate,
  FORWARDED_AUTHORIZATION,
  principalFromClaims,
  requirePermission,
} from "../src/auth.ts";

const claims = (extra: Record<string, unknown>) =>
  ({ sub: "sub-1", client_id: "client-1", ...extra }) as unknown as CognitoAccessTokenPayload;

describe("principalFromClaims", () => {
  it("treats tokens without username as machine clients and keeps only our scopes", () => {
    expect(
      principalFromClaims(
        claims({ scope: "job-jockey/read other-api/execute job-jockey/unknown openid" }),
      ),
    ).toEqual({ type: "client", id: "client-1", permissions: ["read"] });
  });

  it("gives clients without scopes no permissions", () => {
    expect(principalFromClaims(claims({}))).toEqual({
      type: "client",
      id: "client-1",
      permissions: [],
    });
  });

  it("accepts roles as an array or a delimited string and drops unknown roles", () => {
    expect(principalFromClaims(claims({ username: "u", roles: ["viewer", "admin", 1] }))).toEqual({
      type: "user",
      id: "sub-1",
      username: "u",
      roles: ["viewer"],
      permissions: ["read"],
    });
    expect(principalFromClaims(claims({ username: "u", roles: "viewer, operator" }))).toMatchObject(
      { roles: ["viewer", "operator"], permissions: ["read", "execute"] },
    );
  });

  it("gives users without a roles claim no permissions", () => {
    expect(principalFromClaims(claims({ username: "u", roles: { x: 1 } }))).toMatchObject({
      roles: [],
      permissions: [],
    });
  });
});

describe("authenticate", () => {
  const verify = vi.fn(async (token: string) => {
    if (token !== "good") throw new Error("bad signature");
    return claims({ username: "u", roles: ["operator"] });
  });
  const app = new Hono<AuthEnv>()
    .use(authenticate({ verify }))
    .get("/read", requirePermission("read"), (c) => c.json(c.var.principal))
    .get("/execute", requirePermission("execute"), (c) => c.text("ok"));

  const call = (path: string, authorization?: string) =>
    app.request(path, { headers: authorization ? { authorization } : {} });

  it("accepts a case-insensitive Bearer scheme", async () => {
    expect((await call("/read", "bearer good")).status).toBe(200);
    expect((await call("/read", "Bearer   good")).status).toBe(200);
    expect(verify).toHaveBeenLastCalledWith("good");
  });

  it("rejects other schemes and malformed headers", async () => {
    expect((await call("/read", "Basic good")).status).toBe(401);
    expect((await call("/read", "Bearer")).status).toBe(401);
  });

  it("rejects tokens that fail verification", async () => {
    expect((await call("/read", "Bearer forged")).status).toBe(401);
  });

  it("enforces each route's permission", async () => {
    expect((await call("/execute", "Bearer good")).status).toBe(200);
  });

  it("reads the token CloudFront forwards, not the origin access control's signature", async () => {
    const res = await app.request("/read", {
      headers: {
        authorization: "AWS4-HMAC-SHA256 Credential=AKIA/cloudfront, Signature=abc",
        [FORWARDED_AUTHORIZATION]: "Bearer good",
      },
    });
    expect(res.status).toBe(200);
    expect(verify).toHaveBeenLastCalledWith("good");
    const forged = await app.request("/read", {
      headers: { authorization: "Bearer good", [FORWARDED_AUTHORIZATION]: "Bearer forged" },
    });
    expect(forged.status).toBe(401);
  });
});
