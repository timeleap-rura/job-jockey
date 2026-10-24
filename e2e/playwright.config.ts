import { defineConfig, devices } from "@playwright/test";
import { CONSOLE_URL, TARGET } from "./support/constants.ts";

export default defineConfig({
  testDir: "browser",
  // Tests switch the IdP's current user, which is global state of the local stack.
  workers: 1,
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["github"], ["html", { open: "never" }]] : "list",
  use: { baseURL: CONSOLE_URL, trace: "retain-on-failure" },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer:
    TARGET === "dev"
      ? {
          command: "pnpm dev",
          cwd: "..",
          url: `${CONSOLE_URL}/api/v1/health`,
          reuseExistingServer: true,
          // Starts Docker containers and applies infra/envs/local to MiniStack first.
          timeout: 300_000,
          stdout: "pipe",
        }
      : {
          command: "node support/stack.ts",
          url: `${CONSOLE_URL}/api/v1/health`,
          reuseExistingServer: !process.env.CI,
          // Starts PostgreSQL and MiniStack containers and applies infra/envs/local first.
          timeout: 300_000,
          stdout: "pipe",
        },
});
