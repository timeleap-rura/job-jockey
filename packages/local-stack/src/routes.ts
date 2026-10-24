import { createApp } from "@job-scheduler/api/app";
import type { ExecutionServiceDeps } from "@job-scheduler/core/executions";
import { Hono } from "hono";
import { type LocalUser, SPA_CLIENT_ID } from "./constants.ts";
import type { MockIdp } from "./idp.ts";

// What CloudFront and S3 serve in AWS, minus the console's static files: /api/* goes to the API
// app and /config.json points the console at the mock IdP. /__dev/user switches who signs in.
// `executions` connects the API to the local database and MiniStack (see localAwsEnv).
export const createLocalRoutes = (idp: MockIdp, executions: () => ExecutionServiceDeps) => {
  const api = createApp({ verifier: idp.verifier, executions });
  return new Hono()
    .get("/__dev/user", (c) => c.json(idp.currentUser()))
    .put("/__dev/user", async (c) => {
      await idp.setCurrentUser(await c.req.json<LocalUser>());
      return c.body(null, 204);
    })
    .get("/config.json", (c) =>
      c.json({
        authority: idp.issuer,
        clientId: SPA_CLIENT_ID,
        cognitoDomain: idp.issuer,
        identityProvider: "Google",
      }),
    )
    .all("/api/*", (c) => api.fetch(c.req.raw));
};
