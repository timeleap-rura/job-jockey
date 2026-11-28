#!/usr/bin/env node
// Usage: check-docs.mjs [root]
// The English documents (README.md, docs/*.md) are canonical and each has a Japanese translation
// next to it (README.ja.md, docs/*.ja.md). Fails when one of a pair is missing, or when their
// headings differ in level or section number (code cites sections as "docs/design.md §2.9").
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const root = process.argv[2] ?? join(import.meta.dirname, "..");

const documents = () => {
  const docs = join(root, "docs");
  const inDocs = existsSync(docs)
    ? readdirSync(docs)
        .filter((f) => f.endsWith(".md"))
        .map((f) => join(docs, f))
    : [];
  return [join(root, "README.md"), join(root, "README.ja.md"), ...inDocs].filter(existsSync);
};

// "## 2.1 Network" => "## 2.1"; headings without a number keep only their level.
const outline = (path) => {
  const headings = [];
  let fenced = false;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (line.startsWith("```")) fenced = !fenced;
    const m = fenced ? null : /^(#{1,6}) +(\d+(?:\.\d+)*\.?)?/.exec(line);
    if (m) headings.push(m[2] ? `${m[1]} ${m[2].replace(/\.$/, "")}` : m[1]);
  }
  return headings;
};

const errors = [];
const files = documents();
for (const path of files) {
  const translation = path.endsWith(".ja.md");
  const pair = translation ? path.replace(/\.ja\.md$/, ".md") : path.replace(/\.md$/, ".ja.md");
  const name = relative(root, path);
  if (!files.includes(pair)) {
    errors.push(
      `${name}: ${translation ? "English original" : "Japanese translation"} ${relative(root, pair)} is missing`,
    );
    continue;
  }
  if (translation) continue;
  const en = outline(path);
  const ja = outline(pair);
  const at = en.findIndex((h, i) => h !== ja[i]);
  if (at !== -1 || en.length !== ja.length) {
    const i = at === -1 ? Math.min(en.length, ja.length) : at;
    errors.push(
      `${name}: headings differ from ${relative(root, pair)} at heading ${i + 1} (${en[i] ?? "none"} vs ${ja[i] ?? "none"})`,
    );
  }
}

for (const e of errors) console.error(`error: ${e}`);
process.exit(errors.length > 0 ? 1 : 0);
