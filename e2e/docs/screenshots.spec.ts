// Takes the screenshots of docs/usage.md (docs/images/console/*.png) from a fresh local stack
// (support/stack.ts) with the sample config: runs a few jobs and pipelines so that every screen has
// something to show, then visits each screen. Run with `pnpm docs:screenshots` from the root.
import { createHash } from "node:crypto";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { CONSOLE_URL, type TestUser } from "../support/constants.ts";
import { repoRoot } from "../support/paths.ts";

const OUT = join(repoRoot, "docs/images/console");
const operator = { username: "alice", roles: ["operator"] } satisfies TestUser;
const viewer = { username: "bob", roles: ["viewer"] } satisfies TestUser;

const signInAs = async (page: Page, user: TestUser) => {
  const res = await page.request.put("/__dev/user", { data: user });
  expect(res.status()).toBe(204);
  await page.goto("/jobs");
  await expect(page.getByRole("region", { name: "signed in user" })).toContainText(user.username);
};

type Resource = { id: string; status: string };

// The API as the signed-in user, through the same origin as the console.
const api = (page: Page) => {
  const token = () =>
    page.evaluate(() => {
      const key = Object.keys(sessionStorage).find((k) => k.startsWith("oidc.user"));
      return key ? (JSON.parse(sessionStorage.getItem(key) ?? "{}").access_token as string) : "";
    });
  const call = async (method: "GET" | "POST", path: string, data?: object) => {
    const body = data === undefined ? undefined : JSON.stringify(data);
    const headers: Record<string, string> = { authorization: `Bearer ${await token()}` };
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      // What CloudFront's origin access control needs to sign a request with a body.
      headers["x-amz-content-sha256"] = createHash("sha256").update(body).digest("hex");
      headers["idempotency-key"] = crypto.randomUUID();
    }
    const res = await page.request.fetch(`/api/v1${path}`, { method, headers, data: body });
    expect(res.ok(), `${method} ${path}: ${res.status()} ${await res.text()}`).toBe(true);
    // Each call returns one of these, as its endpoint does.
    return (await res.json()) as { execution: Resource; run: Resource };
  };
  return {
    runJob: async (job: string, input?: object) =>
      (await call("POST", `/jobs/${job}/runs`, input ? { input } : {})).execution.id,
    runPipeline: async (pipeline: string, input?: object) =>
      (await call("POST", `/pipelines/${pipeline}/runs`, input ? { input } : {})).run.id,
    stopExecution: (id: string) => call("POST", `/executions/${id}/stop`, {}),
    execution: async (id: string) => (await call("GET", `/executions/${id}`)).execution,
    run: async (id: string) => (await call("GET", `/pipeline-runs/${id}`)).run,
  };
};

const ACTIVE = ["EXECUTION_STATUS_PENDING", "EXECUTION_STATUS_RUNNING"];
const settled = async (read: () => Promise<{ status: string }>) =>
  expect.poll(async () => ACTIVE.includes((await read()).status), { timeout: 120_000 }).toBe(false);

const shot = async (page: Page, name: string) => {
  // Durations of running executions tick; let the page settle after the last fetch.
  await page.waitForLoadState("networkidle");
  await page.screenshot({ path: join(OUT, `${name}.png`), fullPage: true });
};

test("console screenshots", async ({ page, browser }) => {
  test.setTimeout(600_000);
  await page.setViewportSize({ width: 1280, height: 800 });
  await signInAs(page, operator);
  const a = api(page);

  // Locally, a Lambda job's logs are its log group's events around the execution (MiniStack does
  // not filter by request id as CloudWatch Logs does), so the executions whose logs are shown run
  // apart from the others and are taken before anything else runs.
  const apart = () => page.waitForTimeout(6_000);
  const overridden = await a.runJob("extract", { step: "extract", source: "orders" });
  await settled(() => a.execution(overridden));
  await page.goto(`/executions/${overridden}`);
  await expect(page.getByLabel("log events")).toContainText("sample job ran", { timeout: 30_000 });
  await shot(page, "execution");

  await apart();
  const failed = await a.runJob("extract", { step: "extract", fail: true });
  await settled(() => a.execution(failed));
  await page.goto(`/executions/${failed}`);
  await expect(page.getByRole("note", { name: "error" })).toBeVisible();
  await expect(page.getByLabel("log events")).toContainText("failed as asked", { timeout: 30_000 });
  await shot(page, "execution-failed");

  // More history: successes, pipeline runs (one failing) and a stopped execution.
  await apart();
  const finished = [
    await a.runJob("extract"),
    await a.runJob("load"),
    await a.runJob("load", { step: "load", sleepSeconds: 3 }),
  ];
  const okRun = await a.runPipeline("sample-etl");
  const failedRun = await a.runPipeline("sample-etl", { fail: true });
  for (const id of finished) await settled(() => a.execution(id));
  await settled(() => a.run(okRun));
  await settled(() => a.run(failedRun));
  const stopped = await a.runJob("extract", { step: "extract", sleepSeconds: 240 });
  await expect
    .poll(async () => (await a.execution(stopped)).status)
    .toBe("EXECUTION_STATUS_RUNNING");
  await a.stopExecution(stopped);
  await settled(() => a.execution(stopped));

  await apart();
  const running = await a.runJob("extract", { step: "extract", sleepSeconds: 240 });
  await expect
    .poll(async () => (await a.execution(running)).status)
    .toBe("EXECUTION_STATUS_RUNNING");
  await page.goto(`/executions/${running}`);
  await expect(page.getByRole("button", { name: "Stop" })).toBeVisible();
  // MiniStack writes a Lambda's logs when it returns, so there are none to follow yet.
  await expect(page.getByRole("heading", { name: "Logs" })).toBeVisible();
  await shot(page, "execution-running");

  // Jobs
  await page.goto("/jobs");
  await expect(page.getByText("1 running")).toBeVisible();
  await shot(page, "jobs");
  await page.goto("/jobs/extract");
  await expect(page.getByRole("group", { name: "Duration of recent executions" })).toBeVisible();
  await shot(page, "job");
  await page.getByRole("button", { name: "Show config file" }).click();
  await expect(page.getByLabel("config/jobs/extract.yaml")).toBeVisible();
  await page.locator(".config-file").screenshot({ path: join(OUT, "job-config.png") });

  // Executions
  await page.goto("/executions");
  await expect(page.getByRole("cell", { name: "RUNNING" })).toBeVisible();
  await shot(page, "executions");

  // Pipelines
  await page.goto("/pipelines");
  await shot(page, "pipelines");
  await page.goto("/pipelines/sample-etl");
  await expect(page.getByRole("img", { name: "pipeline graph" })).toBeVisible();
  await expect(page.getByRole("group", { name: "Duration of recent runs" })).toBeVisible();
  await shot(page, "pipeline");
  await page.goto("/pipeline-runs");
  await shot(page, "pipeline-runs");
  await page.goto(`/pipeline-runs/${okRun}`);
  await expect(page.getByRole("link", { name: "load: SUCCEEDED" })).toBeVisible();
  await shot(page, "pipeline-run");
  await page.goto(`/pipeline-runs/${failedRun}`);
  await expect(page.getByRole("button", { name: "Retry failed nodes" })).toBeVisible();
  await shot(page, "pipeline-run-failed");

  // Audit log and config revisions
  await page.goto("/audit");
  await expect(page.getByRole("cell", { name: "config.apply" })).toBeVisible();
  await shot(page, "audit");
  await page.getByRole("row").filter({ hasText: "config.apply" }).getByRole("link").click();
  await expect(page.getByRole("heading", { name: "Changes" })).toBeVisible();
  await shot(page, "config-revision");

  // What a viewer sees in place of the run form.
  await a.stopExecution(running);
  // A new context signs in afresh, as the viewer.
  const context = await browser.newContext({
    baseURL: CONSOLE_URL,
    viewport: { width: 1280, height: 800 },
  });
  const viewerPage = await context.newPage();
  await signInAs(viewerPage, viewer);
  await viewerPage.goto("/jobs/extract");
  const run = viewerPage
    .locator("section")
    .filter({ has: viewerPage.getByRole("heading", { name: "Run", exact: true }) });
  await expect(run.getByText(/Running needs the operator role/)).toBeVisible();
  await run.screenshot({ path: join(OUT, "run-viewer.png") });
  await context.close();
});
