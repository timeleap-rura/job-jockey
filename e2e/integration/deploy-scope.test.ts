// scripts/deploy-scope.sh, which lets the deploy workflow skip Terraform when only config/ changed,
// run against a throwaway git repository and a fake `gh` that serves the run list through real jq.
// A wrong "infra=false" would leave infrastructure changes undeployed, so the fallbacks are covered.
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { repoRoot } from "../support/paths.ts";

const script = join(repoRoot, "scripts/deploy-scope.sh");

// Applies the --jq filter of `gh run list` to FAKE_RUNS, as gh does.
const FAKE_GH = `#!/usr/bin/env bash
while [ $# -gt 0 ]; do
  if [ "$1" = "--jq" ]; then filter="$2"; fi
  shift
done
echo "$FAKE_RUNS" | jq -r "$filter"
`;

let dir: string;
let bin: string;

const git = (...args: string[]) =>
  execFileSync("git", args, {
    cwd: dir,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    },
  }).trim();

const commit = (files: Record<string, string>) => {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  git("add", "-A");
  git("commit", "-q", "-m", Object.keys(files).join(" "));
  return git("rev-parse", "HEAD");
};

type Run = { headSha: string; displayTitle: string };

const scope = (runs: Run[], env = "dev", full?: string) =>
  execFileSync(script, full === undefined ? [env] : [env, full], {
    cwd: dir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FAKE_RUNS: JSON.stringify(runs) },
  }).trim();

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "deploy-scope-"));
  bin = join(dir, ".bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "gh"), FAKE_GH);
  chmodSync(join(bin, "gh"), 0o755);
  git("init", "-q");
  writeFileSync(join(dir, ".gitignore"), ".bin/\n");
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("deploy-scope.sh", () => {
  it("applies only the config when only config/ changed since the last deploy", () => {
    const base = commit({ "apps/api/a.ts": "1", "config/jobs/a.yaml": "1" });
    commit({ "config/jobs/a.yaml": "2", "config/jobs/b.yaml": "1" });
    expect(scope([{ headSha: base, displayTitle: "deploy dev" }])).toBe("infra=false");
  });

  it("deploys everything when anything outside config/ changed", () => {
    const base = commit({ "apps/api/a.ts": "1", "config/jobs/a.yaml": "1" });
    commit({ "config/jobs/a.yaml": "2" });
    commit({ "infra/modules/x/main.tf": "1" });
    expect(scope([{ headSha: base, displayTitle: "deploy dev" }])).toBe("infra=true");
  });

  it("compares with the most recent successful deploy of the same environment", () => {
    const older = commit({ "apps/api/a.ts": "1" });
    const prd = commit({ "apps/api/a.ts": "2" });
    const dev = commit({ "config/jobs/a.yaml": "1" });
    commit({ "config/jobs/a.yaml": "2" });
    const runs = [
      { headSha: dev, displayTitle: "deploy dev" },
      { headSha: older, displayTitle: "deploy dev" },
    ];
    expect(scope(runs)).toBe("infra=false");
    // A deploy from before the last change to apps/ needs everything.
    expect(scope([{ headSha: prd, displayTitle: "deploy prd" }], "prd")).toBe("infra=false");
    expect(scope([{ headSha: older, displayTitle: "deploy prd" }], "prd")).toBe("infra=true");
  });

  it("deploys everything without a successful deploy of the environment", () => {
    const base = commit({ "apps/api/a.ts": "1" });
    commit({ "config/jobs/a.yaml": "1" });
    expect(scope([])).toBe("infra=true");
    // Runs of other environments, or from before run-name was set, do not count.
    expect(scope([{ headSha: base, displayTitle: "deploy stg" }])).toBe("infra=true");
    expect(scope([{ headSha: base, displayTitle: "Rename the project" }])).toBe("infra=true");
  });

  it("deploys everything when the last deployed commit is not in the history", () => {
    commit({ "apps/api/a.ts": "1" });
    const unknown = "0123456789abcdef0123456789abcdef01234567";
    expect(scope([{ headSha: unknown, displayTitle: "deploy dev" }])).toBe("infra=true");
  });

  it("deploys everything when full is requested", () => {
    const base = commit({ "apps/api/a.ts": "1" });
    commit({ "config/jobs/a.yaml": "1" });
    const runs = [{ headSha: base, displayTitle: "deploy dev" }];
    expect(scope(runs, "dev", "true")).toBe("infra=true");
    expect(scope(runs, "dev", "false")).toBe("infra=false");
  });

  it("fails instead of guessing when the run list cannot be read", () => {
    commit({ "apps/api/a.ts": "1" });
    writeFileSync(join(bin, "gh"), "#!/usr/bin/env bash\nexit 1\n");
    expect(() => scope([])).toThrow();
  });
});
