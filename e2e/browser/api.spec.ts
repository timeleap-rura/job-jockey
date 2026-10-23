import { type APIRequestContext, expect, test } from "@playwright/test";
import { IDP_URL, M2M_CLIENT_ID } from "../support/constants.ts";

const clientCredentialsToken = async (request: APIRequestContext, scope: string) => {
  const res = await request.post(`${IDP_URL}/token`, {
    form: { grant_type: "client_credentials", client_id: M2M_CLIENT_ID, scope },
  });
  expect(res.ok()).toBe(true);
  return ((await res.json()) as { access_token: string }).access_token;
};

test.describe("API through the console origin", () => {
  test("health check is public", async ({ request }) => {
    const res = await request.get("/api/v1/health");
    expect(await res.json()).toEqual({ status: "ok" });
  });

  test("the OpenAPI document is public", async ({ request }) => {
    const res = await request.get("/api/v1/openapi.json");
    expect(((await res.json()) as { info: { title: string } }).info.title).toBe(
      "Job Scheduler API",
    );
  });

  test("rejects requests without a valid token", async ({ request }) => {
    expect((await request.get("/api/v1/me")).status()).toBe(401);
    const forged = await request.get("/api/v1/me", { headers: { authorization: "Bearer x.y.z" } });
    expect(forged.status()).toBe(401);
  });

  test("authorizes M2M clients by scope", async ({ request }) => {
    const token = await clientCredentialsToken(request, "job-scheduler/read job-scheduler/execute");
    const res = await request.get("/api/v1/me", { headers: { authorization: `Bearer ${token}` } });
    expect(await res.json()).toEqual({
      type: "client",
      id: M2M_CLIENT_ID,
      permissions: ["read", "execute"],
    });
  });

  test("forbids M2M clients without the required scope", async ({ request }) => {
    const token = await clientCredentialsToken(request, "job-scheduler/execute");
    const res = await request.get("/api/v1/me", { headers: { authorization: `Bearer ${token}` } });
    expect(res.status()).toBe(403);
  });
});
