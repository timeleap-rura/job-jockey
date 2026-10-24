import { unitTestConfig } from "../../vitest.shared.ts";

// Excluded files need real infrastructure and are covered by e2e/integration:
// - migrate.ts / migrate-cli.ts: migrations.test.ts and the local dev setup (pnpm dev)
// - the AWS adapters: aws-adapters.test.ts against MiniStack
export default unitTestConfig([
  "src/db/schema.ts",
  "src/db/migrate.ts",
  "src/db/migrate-cli.ts",
  "src/adapters/aws/inspector.ts",
  "src/adapters/aws/scheduler.ts",
  "src/adapters/aws/secrets.ts",
  "src/adapters/aws/logs.ts",
  "src/adapters/aws/workflow.ts",
  "src/adapters/aws/queue.ts",
  "src/testing/**",
  "src/**/index.ts",
  "src/index.ts",
]);
