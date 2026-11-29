// Takes the screenshots of docs/usage.md (docs/screenshots.spec.ts) on the same stack as the
// browser e2e suite. Run with `pnpm docs:screenshots` from the root.
import { defineConfig, devices } from "@playwright/test";
import base from "./playwright.config.ts";

export default defineConfig({
  ...base,
  testDir: "docs",
  retries: 0,
  reporter: "list",
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"], colorScheme: "light" } }],
});
