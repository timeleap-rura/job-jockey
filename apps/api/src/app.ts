import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import type { Permission } from "@job-scheduler/core";
import { HTTPException } from "hono/http-exception";
import { type AccessTokenVerifier, type AuthEnv, authenticate, requirePermission } from "./auth.ts";

export type { AccessTokenVerifier };

export interface AppDeps {
  verifier: AccessTokenVerifier;
}

const ErrorSchema = z.object({ error: z.object({ message: z.string() }) }).openapi("Error");

const MeSchema = z
  .discriminatedUnion("type", [
    z.object({
      type: z.literal("user"),
      id: z.string(),
      username: z.string(),
      email: z.string().optional(),
      roles: z.array(z.enum(["viewer", "operator"])),
      permissions: z.array(z.enum(["read", "execute"])),
    }),
    z.object({
      type: z.literal("client"),
      id: z.string(),
      permissions: z.array(z.enum(["read", "execute"])),
    }),
  ])
  .openapi("Me");

const healthRoute = createRoute({
  method: "get",
  path: "/health",
  responses: {
    200: {
      description: "OK",
      content: { "application/json": { schema: z.object({ status: z.literal("ok") }) } },
    },
  },
});

const authErrorResponses = {
  401: { description: "Unauthenticated", content: { "application/json": { schema: ErrorSchema } } },
  403: { description: "Forbidden", content: { "application/json": { schema: ErrorSchema } } },
} as const;

export const createApp = ({ verifier }: AppDeps) => {
  // Every non-public route must spread this into its middleware.
  const guard = (permission: Permission) => [authenticate(verifier), requirePermission(permission)];

  const meRoute = createRoute({
    method: "get",
    path: "/me",
    security: [{ bearer: [] }],
    middleware: guard("read"),
    responses: {
      200: {
        description: "Authenticated principal",
        content: { "application/json": { schema: MeSchema } },
      },
      ...authErrorResponses,
    },
  });

  const app = new OpenAPIHono<AuthEnv>().basePath("/api/v1");

  app.onError((err, c) => {
    if (err instanceof HTTPException) {
      return c.json({ error: { message: err.message } }, err.status);
    }
    console.error(err);
    return c.json({ error: { message: "internal server error" } }, 500);
  });
  app.notFound((c) => c.json({ error: { message: "not found" } }, 404));

  app.openAPIRegistry.registerComponent("securitySchemes", "bearer", {
    type: "http",
    scheme: "bearer",
    bearerFormat: "JWT",
  });
  app.doc31("/openapi.json", {
    openapi: "3.1.0",
    info: { title: "Job Scheduler API", version: "v1" },
  });

  const routes = app
    .openapi(healthRoute, (c) => c.json({ status: "ok" as const }, 200))
    .openapi(meRoute, (c) => c.json(c.var.principal, 200));

  return routes;
};

export type AppType = ReturnType<typeof createApp>;
