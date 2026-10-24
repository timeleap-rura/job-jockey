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

// Against the sample config (packages/local-stack/config): jobs run for real on MiniStack.
test.describe("jobs", () => {
  type Execution = { id: string; status: string; output: unknown };
  const auth = (token: string) => ({ authorization: `Bearer ${token}` });

  test("lists the jobs applied from the config", async ({ request }) => {
    const token = await clientCredentialsToken(request, "job-scheduler/read");
    const res = await request.get("/api/v1/jobs", { headers: auth(token) });
    const { items } = (await res.json()) as { items: { name: string }[] };
    expect(items.map((j) => j.name)).toEqual(expect.arrayContaining(["extract", "load"]));
  });

  test("runs a job manually and shows its result and logs", async ({ request }) => {
    const token = await clientCredentialsToken(request, "job-scheduler/read job-scheduler/execute");
    const res = await request.post("/api/v1/jobs/extract/runs", {
      headers: { ...auth(token), "idempotency-key": crypto.randomUUID() },
      data: { input: { from: "e2e" } },
    });
    expect(res.status()).toBe(202);
    const { id } = (await res.json()) as Execution;

    await expect
      .poll(
        async () =>
          (
            (await (
              await request.get(`/api/v1/executions/${id}`, { headers: auth(token) })
            ).json()) as Execution
          ).status,
        { timeout: 60_000 },
      )
      .toBe("SUCCEEDED");
    const execution = (await (
      await request.get(`/api/v1/executions/${id}`, { headers: auth(token) })
    ).json()) as Execution;
    expect(execution.output).toEqual({ ok: true, input: { step: "extract", from: "e2e" } });

    await expect
      .poll(
        async () => {
          const logs = (await (
            await request.get(`/api/v1/executions/${id}/logs`, { headers: auth(token) })
          ).json()) as { events: { message: string }[] };
          return logs.events.some((e) => e.message.includes("sample job ran"));
        },
        { timeout: 30_000 },
      )
      .toBe(true);
  });

  test("stops a running job", async ({ request }) => {
    const token = await clientCredentialsToken(request, "job-scheduler/read job-scheduler/execute");
    const res = await request.post("/api/v1/jobs/extract/runs", {
      headers: auth(token),
      data: { input: { sleepSeconds: 60 } },
    });
    const { id } = (await res.json()) as Execution;
    const status = async () =>
      (
        (await (
          await request.get(`/api/v1/executions/${id}`, { headers: auth(token) })
        ).json()) as Execution
      ).status;
    await expect.poll(status, { timeout: 60_000 }).toBe("RUNNING");
    const stopped = await request.post(`/api/v1/executions/${id}/stop`, { headers: auth(token) });
    expect(stopped.status()).toBe(202);
    expect(((await stopped.json()) as Execution).status).toBe("ABORTED");
  });

  test("forbids running jobs without the execute scope", async ({ request }) => {
    const token = await clientCredentialsToken(request, "job-scheduler/read");
    const res = await request.post("/api/v1/jobs/extract/runs", { headers: auth(token), data: {} });
    expect(res.status()).toBe(403);
  });
});

test.describe("pipelines", () => {
  type Run = { id: string; status: string; nodes: { id: string; status: string }[] };
  const auth = (token: string) => ({ authorization: `Bearer ${token}` });

  test("runs a pipeline manually and shows each node", async ({ request }) => {
    const token = await clientCredentialsToken(request, "job-scheduler/read job-scheduler/execute");
    const listed = (await (
      await request.get("/api/v1/pipelines", { headers: auth(token) })
    ).json()) as { items: { name: string }[] };
    expect(listed.items.map((p) => p.name)).toContain("sample-etl");

    const res = await request.post("/api/v1/pipelines/sample-etl/runs", {
      headers: { ...auth(token), "idempotency-key": crypto.randomUUID() },
      data: { input: { from: "e2e" } },
    });
    expect(res.status()).toBe(202);
    const { id } = (await res.json()) as Run;
    const run = async () =>
      (await (
        await request.get(`/api/v1/pipeline-runs/${id}`, { headers: auth(token) })
      ).json()) as Run;
    await expect.poll(async () => (await run()).status, { timeout: 90_000 }).toBe("SUCCEEDED");
    expect(Object.fromEntries((await run()).nodes.map((n) => [n.id, n.status]))).toEqual({
      "extract-orders": "SUCCEEDED",
      "extract-customers": "SUCCEEDED",
      load: "SUCCEEDED",
    });
  });

  test("forbids running pipelines without the execute scope", async ({ request }) => {
    const token = await clientCredentialsToken(request, "job-scheduler/read");
    const res = await request.post("/api/v1/pipelines/sample-etl/runs", {
      headers: auth(token),
      data: {},
    });
    expect(res.status()).toBe(403);
  });
});
