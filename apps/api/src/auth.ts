import {
  isRole,
  type Permission,
  permissionsForRoles,
  RESOURCE_SERVER_IDENTIFIER,
  type Role,
} from "@job-jockey/core";
import type { CognitoAccessTokenPayload } from "aws-jwt-verify/jwt-model";
import { createMiddleware } from "hono/factory";
import { HTTPException } from "hono/http-exception";

export type Principal =
  | {
      type: "user";
      id: string;
      username: string;
      email?: string;
      roles: Role[];
      permissions: Permission[];
    }
  | { type: "client"; id: string; permissions: Permission[] };

export interface AccessTokenVerifier {
  verify(token: string): Promise<CognitoAccessTokenPayload>;
}

export type AuthEnv = { Variables: { principal: Principal } };

const asStringArray = (v: unknown): string[] => {
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === "string");
  if (typeof v === "string") return v.split(/[\s,]+/).filter(Boolean);
  return [];
};

export const principalFromClaims = (claims: CognitoAccessTokenPayload): Principal => {
  // Tokens issued by the client_credentials grant carry no username.
  if (typeof claims.username !== "string") {
    const prefix = `${RESOURCE_SERVER_IDENTIFIER}/`;
    const permissions = asStringArray(claims.scope)
      .filter((s) => s.startsWith(prefix))
      .map((s) => s.slice(prefix.length))
      .filter((p): p is Permission => p === "read" || p === "execute");
    return { type: "client", id: claims.client_id, permissions };
  }
  // "roles" is added to the access token by the pre token generation trigger.
  const roles = asStringArray(claims.roles).filter(isRole);
  const email = typeof claims.email === "string" ? claims.email : undefined;
  return {
    type: "user",
    id: claims.sub,
    username: claims.username,
    ...(email ? { email } : {}),
    roles,
    permissions: permissionsForRoles(roles),
  };
};

// Behind CloudFront, the origin access control signs the request to the function URL in
// Authorization, so the caller's bearer token arrives in this header instead (moved there by the
// viewer request function, infra/modules/frontend/api-request.js, which also drops a header of
// this name sent without Authorization).
export const FORWARDED_AUTHORIZATION = "x-forwarded-authorization";

export const authenticate = (verifier: AccessTokenVerifier) =>
  createMiddleware<AuthEnv>(async (c, next) => {
    const header = c.req.header(FORWARDED_AUTHORIZATION) ?? c.req.header("authorization");
    const token = header?.match(/^Bearer\s+(.+)$/i)?.[1];
    if (!token) throw new HTTPException(401, { message: "missing bearer token" });
    let claims: CognitoAccessTokenPayload;
    try {
      claims = await verifier.verify(token);
    } catch {
      throw new HTTPException(401, { message: "invalid token" });
    }
    c.set("principal", principalFromClaims(claims));
    await next();
  });

export const requirePermission = (permission: Permission) =>
  createMiddleware<AuthEnv>(async (c, next) => {
    if (!c.var.principal.permissions.includes(permission)) {
      throw new HTTPException(403, { message: `permission "${permission}" required` });
    }
    await next();
  });
