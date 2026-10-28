#!/usr/bin/env node
import { run } from "./main.ts";

const code = await run(process.argv.slice(2), {
  cwd: process.cwd(),
  env: process.env,
  stdout: (s) => process.stdout.write(s),
  stderr: (s) => process.stderr.write(s),
});
// Exit explicitly: --local leaves a database pool open.
process.exit(code);
