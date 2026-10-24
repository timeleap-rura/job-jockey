import { toJson } from "@bufbuild/protobuf";
import { ValueSchema } from "@bufbuild/protobuf/wkt";
import {
  ApiError,
  createClient,
  ExecutionService,
  ExecutionStatus,
  enumLabel,
  JobService,
  NodeStatusSchema,
  PipelineService,
} from "@job-jockey/proto";
import { type APIRequestContext, expect, test } from "@playwright/test";
import { IDP_URL, M2M_CLIENT_ID } from "../support/constants.ts";

const clientCredentialsToken = async (request: APIRequestContext, scope: string) => {
  const res = await request.post(`${IDP_URL}/token`, {
    form: { grant_type: "client_credentials", client_id: M2M_CLIENT_ID, scope },
  });
  expect(res.ok()).toBe(true);
  return ((await res.json()) as { access_token: string }).access_token;
};

// The generated clients, as an M2M client in TypeScript uses them (binary protobuf).
const clientsFor = (baseURL: string | undefined, token: string) => {
  const transport = {
    baseUrl: `${baseURL}/api/v1`,
    headers: () => ({ authorization: `Bearer ${token}` }),
  };
  return {
    jobs: createClient(JobService, transport),
    executions: createClient(ExecutionService, transport),
    pipelines: createClient(PipelineService, transport),
  };
};

const statusOf = (call: Promise<unknown>) =>
  call.then(
    () => 200,
    (e: unknown) => (e instanceof ApiError ? e.status : Promise.reject(e)),
  );

test.describe("API through the console origin", () => {
  test("health check is public", async ({ request }) => {
    const res = await request.get("/api/v1/health");
    expect(await res.json()).toEqual({ status: "ok" });
  });

  test("rejects requests without a valid token", async ({ request }) => {
    expect((await request.get("/api/v1/me")).status()).toBe(401);
    const forged = await request.get("/api/v1/me", { headers: { authorization: "Bearer x.y.z" } });
    expect(forged.status()).toBe(401);
  });

  test("authorizes M2M clients by scope, answering curl in JSON", async ({ request }) => {
    const token = await clientCredentialsToken(request, "job-jockey/read job-jockey/execute");
    const res = await request.get("/api/v1/me", { headers: { authorization: `Bearer ${token}` } });
    expect(res.headers()["content-type"]).toBe("application/json");
    expect(await res.json()).toEqual({
      me: { client: { id: M2M_CLIENT_ID, permissions: ["PERMISSION_READ", "PERMISSION_EXECUTE"] } },
    });
  });

  test("forbids M2M clients without the required scope", async ({ request }) => {
    const token = await clientCredentialsToken(request, "job-jockey/execute");
    const res = await request.get("/api/v1/me", { headers: { authorization: `Bearer ${token}` } });
    expect(res.status()).toBe(403);
  });
});

// Against the sample config (packages/local-stack/config): jobs run for real on MiniStack.
test.describe("jobs", () => {
  test("lists the jobs applied from the config", async ({ request, baseURL }) => {
    const token = await clientCredentialsToken(request, "job-jockey/read");
    const { items } = await clientsFor(baseURL, token).jobs.listJobs();
    expect(items.map((j) => j.name)).toEqual(expect.arrayContaining(["extract", "load"]));
  });

  test("runs a job manually and shows its result and logs", async ({ request, baseURL }) => {
    const token = await clientCredentialsToken(request, "job-jockey/read job-jockey/execute");
    const { executions } = clientsFor(baseURL, token);
    const started = await executions.runJob(
      { name: "extract", input: { from: "e2e" } },
      { headers: { "idempotency-key": crypto.randomUUID() } },
    );
    const id = started.execution?.id ?? "";

    await expect
      .poll(async () => (await executions.getExecution({ id })).execution?.status, {
        timeout: 60_000,
      })
      .toBe(ExecutionStatus.SUCCEEDED);
    const { execution } = await executions.getExecution({ id });
    expect(execution?.output && toJson(ValueSchema, execution.output)).toEqual({
      ok: true,
      input: { step: "extract", from: "e2e" },
    });

    await expect
      .poll(
        async () =>
          (await executions.getExecutionLogs({ id })).events.some((e) =>
            e.message.includes("sample job ran"),
          ),
        { timeout: 30_000 },
      )
      .toBe(true);
  });

  test("stops a running job", async ({ request, baseURL }) => {
    const token = await clientCredentialsToken(request, "job-jockey/read job-jockey/execute");
    const { executions } = clientsFor(baseURL, token);
    const started = await executions.runJob({ name: "extract", input: { sleepSeconds: 60 } });
    const id = started.execution?.id ?? "";
    await expect
      .poll(async () => (await executions.getExecution({ id })).execution?.status, {
        timeout: 60_000,
      })
      .toBe(ExecutionStatus.RUNNING);
    const stopped = await executions.stopExecution({ id });
    expect(stopped.execution?.status).toBe(ExecutionStatus.ABORTED);
  });

  test("forbids running jobs without the execute scope", async ({ request, baseURL }) => {
    const token = await clientCredentialsToken(request, "job-jockey/read");
    const { executions } = clientsFor(baseURL, token);
    expect(await statusOf(executions.runJob({ name: "extract" }))).toBe(403);
  });
});

test.describe("pipelines", () => {
  test("runs a pipeline manually and shows each node", async ({ request, baseURL }) => {
    const token = await clientCredentialsToken(request, "job-jockey/read job-jockey/execute");
    const { pipelines } = clientsFor(baseURL, token);
    const listed = await pipelines.listPipelines();
    expect(listed.items.map((p) => p.name)).toContain("sample-etl");

    const started = await pipelines.runPipeline(
      { name: "sample-etl", input: { from: "e2e" } },
      { headers: { "idempotency-key": crypto.randomUUID() } },
    );
    const id = started.run?.id ?? "";
    const run = async () => (await pipelines.getPipelineRun({ id })).run;
    await expect
      .poll(async () => (await run())?.status, { timeout: 90_000 })
      .toBe(ExecutionStatus.SUCCEEDED);
    const nodes = (await run())?.nodes ?? [];
    expect(
      Object.fromEntries(nodes.map((n) => [n.node?.id, enumLabel(NodeStatusSchema, n.status)])),
    ).toEqual({
      "extract-orders": "SUCCEEDED",
      "extract-customers": "SUCCEEDED",
      load: "SUCCEEDED",
    });
  });

  test("forbids running pipelines without the execute scope", async ({ request, baseURL }) => {
    const token = await clientCredentialsToken(request, "job-jockey/read");
    const { pipelines } = clientsFor(baseURL, token);
    expect(await statusOf(pipelines.runPipeline({ name: "sample-etl" }))).toBe(403);
  });
});
