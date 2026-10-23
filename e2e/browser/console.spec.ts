import { expect, type Page, test } from "@playwright/test";
import { CONSOLE_URL, IDP_URL, SPA_CLIENT_ID, type TestUser } from "../support/constants.ts";

const signInAs = async (page: Page, user: TestUser) => {
  const res = await page.request.put("/__e2e/user", { data: user });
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
    expect(url.searchParams.get("identity_provider")).toBe("Google");

    await expect(page.getByText('"username": "google_alice"')).toBeVisible();
    await expect(page.getByText('"execute"')).toBeVisible();
    await expect(page).toHaveURL(`${CONSOLE_URL}/`);
  });

  test("returns to the deep link that started the sign-in", async ({ page }) => {
    await signInAs(page, { username: "google_bob", roles: ["viewer"] });
    await page.goto("/jobs/daily-report?tab=runs");
    await expect(page.getByText('"username": "google_bob"')).toBeVisible();
    await expect(page).toHaveURL(`${CONSOLE_URL}/jobs/daily-report?tab=runs`);
  });

  test("shows an error for users without any role", async ({ page }) => {
    await signInAs(page, { username: "google_carol", roles: [] });
    await page.goto("/");
    await expect(page.getByRole("alert")).toHaveText("GET /me failed: 403");
  });

  test("logs out through the Cognito logout endpoint", async ({ page }) => {
    await signInAs(page, { username: "google_alice", roles: ["operator"] });
    await page.goto("/");
    await expect(page.getByText('"username": "google_alice"')).toBeVisible();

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
  test("serves the SPA for client-side routes but 404s missing assets", async ({ request }) => {
    const route = await request.get("/pipelines/nightly", { maxRedirects: 0 });
    expect(route.status()).toBe(200);
    expect(await route.text()).toContain('<div id="root">');
    expect((await request.get("/assets/missing.js")).status()).toBe(404);
  });
});
