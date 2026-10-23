// A local stand-in for the deployed stack, used by the browser e2e suite:
//   - an OIDC provider playing the Cognito user pool (oauth2-mock-server)
//   - a "CloudFront" server routing /api/* to the real Hono app and everything else to the built
//     console in apps/web/dist, with the same SPA rewrite as the CloudFront function
//
// Run with: node support/stack.ts (Node.js strips the types).
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { createApp } from "@job-scheduler/api/app";
import { JwtVerifier } from "aws-jwt-verify";
import type { Jwk } from "aws-jwt-verify/jwk";
import type { CognitoAccessTokenPayload } from "aws-jwt-verify/jwt-model";
import { Hono } from "hono";
import { OAuth2Server } from "oauth2-mock-server";
import {
  CONSOLE_PORT,
  IDP_PORT,
  M2M_CLIENT_ID,
  SPA_CLIENT_ID,
  type TestUser,
} from "./constants.ts";

const webDist = join(dirname(fileURLToPath(import.meta.url)), "../../apps/web/dist");

// The user the IdP signs in next; tests switch it with PUT /__e2e/user.
let currentUser: TestUser = { username: "google_alice", roles: ["operator"] };

const idp = new OAuth2Server();
await idp.issuer.keys.generate("RS256");
idp.service.on("beforeTokenSigning", (token, req) => {
  const body = req.body as Record<string, string | undefined>;
  // Shape the tokens like Cognito access tokens (see the pre token generation trigger).
  token.payload.token_use = "access";
  if (body.grant_type === "client_credentials") {
    token.payload.client_id = M2M_CLIENT_ID;
    token.payload.sub = M2M_CLIENT_ID;
    token.payload.scope = body.scope ?? "";
  } else {
    token.payload.client_id = SPA_CLIENT_ID;
    token.payload.sub = `sub-${currentUser.username}`;
    token.payload.username = currentUser.username;
    token.payload.roles = currentUser.roles;
  }
});
await idp.start(IDP_PORT, "localhost");
const issuer = idp.issuer.url ?? `http://localhost:${IDP_PORT}`;

const verifier = JwtVerifier.create({ issuer, audience: null });
// oauth2-mock-server and aws-jwt-verify declare structurally different JWK types.
verifier.cacheJwks({ keys: idp.issuer.keys.toJSON() as unknown as Jwk[] });
const api = createApp({
  verifier: {
    verify: async (token) => (await verifier.verify(token)) as CognitoAccessTokenPayload,
  },
});

const indexHtml = await readFile(join(webDist, "index.html"), "utf8");

const cloudfront = new Hono()
  .put("/__e2e/user", async (c) => {
    currentUser = await c.req.json<TestUser>();
    return c.body(null, 204);
  })
  .get("/config.json", (c) =>
    c.json({
      authority: issuer,
      clientId: SPA_CLIENT_ID,
      cognitoDomain: issuer,
      identityProvider: "Google",
    }),
  )
  .all("/api/*", (c) => api.fetch(c.req.raw))
  .use("/*", serveStatic({ root: webDist }))
  .get("*", (c) => (c.req.path.split("/").pop()?.includes(".") ? c.notFound() : c.html(indexHtml)));

serve({ fetch: cloudfront.fetch, port: CONSOLE_PORT, hostname: "localhost" });
console.log(`console on http://localhost:${CONSOLE_PORT}, IdP on ${issuer}`);
