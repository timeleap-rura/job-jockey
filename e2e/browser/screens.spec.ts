// The console's screens against the local backend: the sample config (packages/local-stack/config)
// applied to MiniStack, whose job-runner really runs the sample job.
import { expect, type Page, test } from "@playwright/test";
import type { TestUser } from "../support/constants.ts";

const signInAs = async (page: Page, user: TestUser) => {
  const res = await page.request.put("/__dev/user", { data: user });
  expect(res.status()).toBe(204);
};
const operator = { username: "google_alice", roles: ["operator"] } satisfies TestUser;
const viewer = { username: "google_bob", roles: ["viewer"] } satisfies TestUser;

test.describe("console screens", () => {
  test("browse jobs, run one with an override, and follow it to its logs", async ({ page }) => {
    await signInAs(page, operator);
    await page.goto("/jobs");
    await page.getByRole("link", { name: "extract", exact: true }).click();
    await expect(page).toHaveURL(/\/jobs\/extract$/);
    await expect(page.getByText("rate(5 minutes)")).toBeVisible();

    await page.getByLabel(/^Input/).fill('{"from": "console"}');
    await page.getByRole("button", { name: "Run now" }).click();
    await expect(page).toHaveURL(/\/executions\/[0-9a-f-]{36}$/);
    await expect(page.getByText("SUCCEEDED", { exact: true }).first()).toBeVisible({
      timeout: 60_000,
    });
    await expect(page.getByLabel("output")).toContainText('"from": "console"');
    await expect(page.getByLabel("log events")).toContainText("sample job ran", {
      timeout: 30_000,
    });

    // The run shows up in the history, filtered by job through the address.
    await page
      .getByRole("navigation", { name: "main" })
      .getByRole("link", { name: "Executions" })
      .click();
    await page.getByLabel("Job").selectOption("extract");
    await expect(page).toHaveURL(/\/executions\?job=extract$/);
    await expect(page.getByText("manual (user:google_alice)").first()).toBeVisible();

    // The job's page charts how long its recent executions took, each point opening its run.
    await page.goto("/jobs/extract");
    const chart = page.getByRole("group", { name: "Duration of recent executions" });
    const point = chart.getByRole("button", { name: /^SUCCEEDED, / }).last();
    await expect(point).toBeVisible();
    await point.click();
    await expect(page).toHaveURL(/\/executions\/[0-9a-f-]{36}$/);
  });

  test("stop a running job from its execution, and run it again", async ({ page }) => {
    await signInAs(page, operator);
    await page.goto("/jobs/extract");
    await page.getByLabel(/^Input/).fill('{"sleepSeconds": 60}');
    await page.getByRole("button", { name: "Run now" }).click();
    await expect(page.getByText("RUNNING", { exact: true })).toBeVisible({ timeout: 60_000 });
    const execution = page.url();

    // The list of jobs shows it running, linked to the running executions of the job.
    await page.goto("/jobs");
    await page.getByRole("link", { name: "1 running" }).click();
    await expect(page).toHaveURL(/\/executions\?job=extract&status=RUNNING$/);
    await page.goto(execution);

    page.once("dialog", (dialog) => void dialog.accept());
    await page.getByRole("button", { name: "Stop" }).click();
    await expect(page.getByText("ABORTED", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Stop" })).toHaveCount(0);

    // Run it again with the same input: a new execution that runs (and is stopped again).
    page.once("dialog", (dialog) => void dialog.accept());
    await page.getByRole("button", { name: "Re-run" }).click();
    await expect(page).not.toHaveURL(execution);
    await expect(page).toHaveURL(/\/executions\/[0-9a-f-]{36}$/);
    await expect(page.getByText('"sleepSeconds": 60')).toBeVisible();
    await expect(page.getByText("RUNNING", { exact: true })).toBeVisible({ timeout: 60_000 });
    page.once("dialog", (dialog) => void dialog.accept());
    await page.getByRole("button", { name: "Stop" }).click();
    await expect(page.getByText("ABORTED", { exact: true })).toBeVisible();
  });

  test("run a pipeline and watch its nodes finish in the graph", async ({ page }) => {
    await signInAs(page, operator);
    await page.goto("/pipelines");
    await page.getByRole("link", { name: "sample-etl" }).click();
    await expect(page.getByRole("img", { name: "pipeline graph" })).toBeVisible();
    await page.getByRole("button", { name: "Run now" }).click();
    await expect(page).toHaveURL(/\/pipeline-runs\/[0-9a-f-]{36}$/);
    const load = page.getByRole("link", { name: "load: SUCCEEDED" });
    await expect(load).toBeVisible({ timeout: 90_000 });
    await expect(page.getByRole("link", { name: "extract-orders: SUCCEEDED" })).toBeVisible();
    await load.click();
    await expect(page).toHaveURL(/\/executions\/[0-9a-f-]{36}$/);
    await expect(page.getByText("pipeline node load")).toBeVisible();
  });

  test("viewers can browse but not run or stop", async ({ page }) => {
    await signInAs(page, viewer);
    await page.goto("/jobs/extract");
    await expect(page.getByText(/Running needs the operator role/)).toBeVisible();
    await expect(page.getByRole("button", { name: "Run now" })).toHaveCount(0);
    await page.goto("/pipelines/sample-etl");
    await expect(page.getByText(/Running needs the operator role/)).toBeVisible();
  });

  test("show a job's config file and copy it", async ({ page, context }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await signInAs(page, viewer);
    await page.goto("/jobs/extract");
    await page.getByRole("button", { name: "Show config file" }).click();
    const file = page.getByLabel("config/jobs/extract.yaml");
    await expect(file).toContainText("rate: 5 minutes");
    await page.getByRole("button", { name: "Copy" }).click();
    await expect(page.getByRole("status")).toHaveText("Copied.");
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    expect(copied).toMatch(/^apiVersion: job-jockey\/v1\nkind: Job\n/);
    expect(copied).toContain("destination: local-alerts");
  });

  test("the audit log shows who ran what, linking to it", async ({ page }) => {
    await signInAs(page, operator);
    await page.goto("/jobs/load");
    await page.getByRole("button", { name: "Run now" }).click();
    await expect(page).toHaveURL(/\/executions\/[0-9a-f-]{36}$/);
    const executionUrl = page.url();
    const executionPath = new URL(executionUrl).pathname;

    await page
      .getByRole("navigation", { name: "main" })
      .getByRole("link", { name: "Audit log" })
      .click();
    await page.getByLabel("Action").selectOption("execution.start");
    await expect(page).toHaveURL(/\/audit\?action=execution\.start$/);
    // Other runs of load may be logged too; take the row of the run started above.
    const row = page.getByRole("row").filter({ has: page.locator(`a[href="${executionPath}"]`) });
    await expect(row).toContainText('"job":"load"');
    await expect(row).toContainText("user:google_alice");
    await row.getByRole("link").click();
    await expect(page).toHaveURL(executionUrl);
  });
});
