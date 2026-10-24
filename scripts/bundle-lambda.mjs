// Usage: node bundle-lambda.mjs <entry.ts> <outdir> [--copy <src>:<dest>]...
// Bundles a Lambda handler into <outdir>/index.mjs (ESM, Node.js 24). The AWS SDK v3 is bundled
// too, so the deployed code does not depend on the SDK version shipped with the runtime.
import { cpSync, rmSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";

const [entry, outdir, ...rest] = process.argv.slice(2);
if (!entry || !outdir) {
  console.error("usage: bundle-lambda.mjs <entry> <outdir> [--copy src:dest]...");
  process.exit(1);
}

rmSync(outdir, { recursive: true, force: true });
await build({
  entryPoints: [entry],
  outfile: join(outdir, "index.mjs"),
  bundle: true,
  platform: "node",
  target: "node24",
  format: "esm",
  minify: true,
  sourcemap: "inline",
  // Optional native binding of node-postgres (used only for local databases); never installed.
  external: ["pg-native"],
  // Some bundled CommonJS dependencies call require(); provide it in the ESM output.
  banner: {
    js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
  },
  logLevel: "warning",
});

for (let i = 0; i < rest.length; i++) {
  if (rest[i] !== "--copy") continue;
  const [src, dest] = (rest[++i] ?? "").split(":");
  cpSync(src, join(outdir, dest), { recursive: true });
}
