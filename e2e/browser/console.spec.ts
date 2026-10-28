import { expect, type Page, test } from "@playwright/test";
import {
  CONSOLE_URL,
  IDP_URL,
  SPA_CLIENT_ID,
  TARGET,
  type TestUser,
} from "../support/constants.ts";

const signedIn = (page: Page) =>
  page.getByRole("region", { name: "signed in user" }).locator(".who");

const signInAs = async (page: Page, user: TestUser) => {
  const res = await page.request.put("/__dev/user", { data: user });
  expect(res.status()).toBe(204);
};

test.describe("console sign-in", () => {
  test("redirects to the IdP and shows the signed-in operator", async ({ page }) => {
    await signInAs(page, { username: "google_alice", roles: ["operator"] });
    const authorize = page.waitForRequest((r) => r.url().startsWith(`${IDP_URL}/authorize`));
    await page.goto("/");

    const url = new URL((await authorize).url());
    expect(url.searchParams.get("client_id")).toBe(SPA_CLIENT_ID);
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("redirect_uri")).toBe(`${CONSOLE_URL}/auth/callback`);
    expect(url.searchParams.get("identity_provider")).toBe("GoogleWorkspace");

    await expect(signedIn(page)).toHaveText("google_alice");
    await expect(page.getByText("(operator)")).toBeVisible();
    // The console starts on the jobs.
    await expect(page).toHaveURL(`${CONSOLE_URL}/jobs`);
  });

  test("returns to the deep link that started the sign-in", async ({ page }) => {
    await signInAs(page, { username: "google_bob", roles: ["viewer"] });
    await page.goto("/jobs/daily-report?tab=runs");
    await expect(signedIn(page)).toHaveText("google_bob");
    await expect(page).toHaveURL(`${CONSOLE_URL}/jobs/daily-report?tab=runs`);
  });

  test("shows an error for users without any role", async ({ page }) => {
    await signInAs(page, { username: "google_carol", roles: [] });
    await page.goto("/");
    await expect(page.getByRole("alert")).toHaveText(/^GET \/me failed: 403/);
  });

  test("signs in again when the API rejects the session", async ({ page }) => {
    await signInAs(page, { username: "google_alice", roles: ["operator"] });
    await page.goto("/");
    await expect(signedIn(page)).toHaveText("google_alice");

    // Simulate a revoked/expired token that the browser still considers valid.
    await page.evaluate(() => {
      for (const key of Object.keys(sessionStorage).filter((k) => k.startsWith("oidc.user"))) {
        const user = JSON.parse(sessionStorage.getItem(key) ?? "{}");
        sessionStorage.setItem(key, JSON.stringify({ ...user, access_token: "revoked" }));
      }
    });
    const authorize = page.waitForRequest((r) => r.url().startsWith(`${IDP_URL}/authorize`));
    await page.reload();
    await authorize;
    await expect(signedIn(page)).toHaveText("google_alice");
    await expect(page.getByRole("alert")).toHaveCount(0);
  });

  test("logs out through the Cognito logout endpoint", async ({ page }) => {
    await signInAs(page, { username: "google_alice", roles: ["operator"] });
    await page.goto("/");
    await expect(signedIn(page)).toHaveText("google_alice");

    const logout = page.waitForRequest((r) => r.url().startsWith(`${IDP_URL}/logout`));
    await page.getByRole("button", { name: "Logout" }).click();
    const url = new URL((await logout).url());
    expect(url.searchParams.get("client_id")).toBe(SPA_CLIENT_ID);
    expect(url.searchParams.get("logout_uri")).toBe(CONSOLE_URL);

    const stored = await page.evaluate(() => Object.keys(sessionStorage));
    expect(stored.filter((k) => k.startsWith("oidc.user"))).toEqual([]);
  });
});

test.describe("static hosting", () => {
  // Only the built console mirrors CloudFront; the Vite dev server serves its own module graph.
  test.skip(TARGET === "dev", "CloudFront behavior is only emulated for the built console");

  test("serves the SPA for client-side routes but 404s missing assets", async ({ request }) => {
    const route = await request.get("/pipelines/nightly", { maxRedirects: 0 });
    expect(route.status()).toBe(200);
    expect(await route.text()).toContain('<div id="root">');
    expect((await request.get("/assets/missing.js")).status()).toBe(404);
  });
});
