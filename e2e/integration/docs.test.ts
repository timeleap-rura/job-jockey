// scripts/check-docs.mjs, which keeps the Japanese translations (*.ja.md) in step with the canonical
// English documents, run against the repository and against throwaway document trees.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { repoRoot } from "../support/paths.ts";

const script = join(repoRoot, "scripts/check-docs.mjs");

let dir: string;

const write = (files: Record<string, string>) => {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
};

const check = (root: string) => {
  const res = spawnSync(process.execPath, [script, root], { encoding: "utf8" });
  return { status: res.status, stderr: res.stderr };
};

const DESIGN_EN =
  "# Design\n\n## 1. Decisions\n\n```sh\n# not a heading\n```\n\n### 1.1 Region\n\n## Notes\n";
const DESIGN_JA =
  "# 設計\n\n[English](design.md) | 日本語\n\n## 1. 決定事項\n\n### 1.1 リージョン\n\n## メモ\n";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "check-docs-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("check-docs", () => {
  it("passes on the repository", () => {
    expect(check(repoRoot)).toEqual({ status: 0, stderr: "" });
  });

  it("passes when every document has a translation with the same headings", () => {
    write({
      "README.md": "# x\n\n## Deployment\n",
      "README.ja.md": "# x\n\n## デプロイ\n",
      "docs/design.md": DESIGN_EN,
      "docs/design.ja.md": DESIGN_JA,
    });
    expect(check(dir).status).toBe(0);
  });

  it("fails when a translation or an original is missing", () => {
    write({ "README.md": "# x\n", "docs/design.ja.md": DESIGN_JA });
    const res = check(dir);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("README.md: Japanese translation README.ja.md is missing");
    expect(res.stderr).toContain("docs/design.ja.md: English original docs/design.md is missing");
  });

  it("fails when a section number or a heading level differs", () => {
    write({
      "README.md": "# x\n",
      "README.ja.md": "# x\n",
      "docs/design.md": DESIGN_EN,
      "docs/design.ja.md": DESIGN_JA.replace("### 1.1", "### 1.2"),
    });
    expect(check(dir).stderr).toContain("at heading 3 (### 1.1 vs ### 1.2)");

    write({ "docs/design.ja.md": DESIGN_JA.replace("## メモ", "### メモ") });
    expect(check(dir).stderr).toContain("at heading 4 (## vs ###)");
  });

  it("fails when the translation has more or fewer headings", () => {
    write({
      "README.md": "# x\n",
      "README.ja.md": "# x\n",
      "docs/design.md": DESIGN_EN,
      "docs/design.ja.md": `${DESIGN_JA}\n## 追加\n`,
    });
    expect(check(dir).stderr).toContain("at heading 5 (none vs ##)");
  });
});
