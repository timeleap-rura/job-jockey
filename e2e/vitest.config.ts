import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["integration/**/*.test.ts"],
    // Pulling and starting the Postgres container can take a while on a cold CI runner.
    testTimeout: 120_000,
    hookTimeout: 180_000,
  },
});
