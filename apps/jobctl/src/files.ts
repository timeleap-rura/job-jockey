import { readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import type { ConfigFiles } from "@job-scheduler/core/config";

// Reads every YAML file under the config directory, keyed by its path relative to it with "/"
// separators. Other files (READMEs, etc.) are not sent to the server.
export async function readConfigDir(dir: string): Promise<ConfigFiles> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  const files: ConfigFiles = {};
  for (const entry of entries) {
    if (!entry.isFile() || !/\.ya?ml$/.test(entry.name)) continue;
    const path = join(entry.parentPath, entry.name);
    files[relative(dir, path).split(sep).join("/")] = await readFile(path, "utf8");
  }
  return files;
}
