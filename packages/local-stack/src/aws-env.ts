// Settings for reaching the local environment's AWS (MiniStack, with infra/envs/local applied by
// `pnpm dev:infra`) and database, as the AWS adapters read them.
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { LOCAL_DATABASE_URL } from "./constants.ts";

export const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../../..");

export function localAwsEnv(): Record<string, string> {
  // The resources infra/envs/local created in MiniStack (JOB_RUNNER_ARN, SCHEDULE_GROUP, ...).
  const terraformOutput = execFileSync(
    "terraform",
    [`-chdir=${join(repoRoot, "infra/envs/local")}`, "output", "-json", "environment"],
    { encoding: "utf8" },
  );
  return {
    ...(JSON.parse(terraformOutput) as Record<string, string>),
    DATABASE_URL: process.env.DATABASE_URL ?? LOCAL_DATABASE_URL,
    AWS_REGION: "ap-northeast-1",
    AWS_ACCESS_KEY_ID: "test",
    AWS_SECRET_ACCESS_KEY: "test",
  };
}
