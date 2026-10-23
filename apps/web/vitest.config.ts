import { mergeConfig } from "vitest/config";
import { unitTestConfig } from "../../vitest.shared.ts";

// main.tsx (browser boot and the OIDC redirect dance) is covered by the Playwright e2e suite.
export default mergeConfig(unitTestConfig(["src/main.tsx"]), {
  test: { environment: "happy-dom" },
});
