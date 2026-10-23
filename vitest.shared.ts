import { defineConfig } from "vitest/config";

// Unit test settings shared by every package. Entry-point wiring (Lambda handlers, browser boot)
// is excluded here and exercised by the e2e suite instead.
export const unitTestConfig = (exclude: string[] = []) =>
  defineConfig({
    test: {
      include: ["test/**/*.test.{ts,tsx}"],
      coverage: {
        provider: "v8",
        include: ["src/**"],
        exclude,
        thresholds: { lines: 90, functions: 90, branches: 85, statements: 90 },
      },
    },
  });
