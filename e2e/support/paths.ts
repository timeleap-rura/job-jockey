import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../..");

// Lambda bundles produced by `pnpm build` (scripts/bundle-lambda.mjs).
export const bundles = {
  api: join(repoRoot, "apps/api/dist/api"),
  migrate: join(repoRoot, "apps/workers/dist/migrate"),
  preTokenGeneration: join(repoRoot, "apps/workers/dist/pre-token-generation"),
  configApply: join(repoRoot, "apps/workers/dist/config-apply"),
  reconciler: join(repoRoot, "apps/workers/dist/reconciler"),
  runnerSteps: join(repoRoot, "apps/workers/dist/runner-steps"),
  orchestrator: join(repoRoot, "apps/workers/dist/orchestrator"),
  pipelineStarter: join(repoRoot, "apps/workers/dist/pipeline-starter"),
  notifier: join(repoRoot, "apps/workers/dist/notifier"),
  retention: join(repoRoot, "apps/workers/dist/retention"),
};

// Sample config applied to the local environment (pnpm dev:apply).
export const localConfigDir = join(repoRoot, "packages/local-stack/config");
