// `pnpm dev:jobctl <command> [options]`: jobctl against the local environment (docker compose
// PostgreSQL + MiniStack), in-process. Uses the sample config in packages/local-stack/config unless
// --config-dir is given. `pnpm dev:apply` is `pnpm dev:jobctl apply`.
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { run } from "@job-scheduler/jobctl";
import { LOCAL_DATABASE_URL } from "./constants.ts";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "../../..");

const git = (...args: string[]) => {
  try {
    return execFileSync("git", args, { cwd: repoRoot, encoding: "utf8" }).trim();
  } catch {
    return "";
  }
};

// Settings of the resources infra/envs/local created in MiniStack.
const terraformOutput = execFileSync(
  "terraform",
  [`-chdir=${join(repoRoot, "infra/envs/local")}`, "output", "-json", "environment"],
  { encoding: "utf8" },
);

const [command = "help", ...rest] = process.argv.slice(2);
const args = [command, "--env", "local", ...rest];
if (command === "diff" || command === "apply") args.push("--local");
if (!rest.includes("--config-dir")) args.push("--config-dir", join(here, "../config"));
if (command === "apply") {
  args.push("--git-sha", git("rev-parse", "--short", "HEAD") || "local");
  args.push("--actor", `local:${git("config", "user.email") || process.env.USER || "unknown"}`);
}

const code = await run(args, {
  cwd: process.cwd(),
  env: {
    ...process.env,
    ...JSON.parse(terraformOutput),
    DATABASE_URL: process.env.DATABASE_URL ?? LOCAL_DATABASE_URL,
    AWS_REGION: "ap-northeast-1",
    AWS_ACCESS_KEY_ID: "test",
    AWS_SECRET_ACCESS_KEY: "test",
  },
  stdout: (s) => process.stdout.write(s),
  stderr: (s) => process.stderr.write(s),
});
process.exit(code);
