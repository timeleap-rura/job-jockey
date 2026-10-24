import { unitTestConfig } from "../../vitest.shared.ts";

// migrate.ts and migrate-cli.ts need a real database; they are covered by
// e2e/integration/migrations.test.ts and the local dev setup (pnpm dev).
export default unitTestConfig([
  "src/db/schema.ts",
  "src/db/migrate.ts",
  "src/db/migrate-cli.ts",
  "src/**/index.ts",
  "src/index.ts",
]);
