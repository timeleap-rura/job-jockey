import { mkdir, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  type ConfigFiles,
  type ConfigResult,
  type Format,
  listEnvironments,
  loadConfig,
  RETENTION_JOB_FILE,
  renderErrors,
  renderPlan,
  retentionJobFile,
} from "@job-jockey/core/config";
import { readConfigDir } from "./files.ts";
import { LambdaTransport, LocalTransport, type Transport } from "./transport.ts";

export const USAGE = `Usage:
  jojo init
      Write the files of job-jockey's own jobs (the retention job) into the config directory, where
      they are missing. Commit them: diff and apply fail without them.
  jojo validate [--env <env>]
      Check the config files without contacting AWS. Checks every environment by default.
  jojo diff --env <env> [--format text|markdown|json]
      Show what apply would change, including checks against the AWS account.
  jojo apply --env <env> --git-sha <sha> --actor <actor> [--format text|markdown|json]
      Apply the config to the environment.

Options:
  --config-dir <dir>   Config directory (default: ./config)
  --function <name>    Lambda to invoke (default: job-jockey-<env>-config-plan for diff,
                       job-jockey-<env>-config-apply for apply)
  --local              Run in-process against DATABASE_URL and AWS_ENDPOINT_URL instead of the
                       Lambda (local development; see pnpm dev:apply)
`;

export type Io = {
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdout: (s: string) => void;
  stderr: (s: string) => void;
};

export type TransportFactory = (options: {
  local: boolean;
  functionName: string;
  env: NodeJS.ProcessEnv;
}) => Transport;

const defaultTransport: TransportFactory = ({ local, functionName, env }) =>
  local ? new LocalTransport(env) : new LambdaTransport(functionName);

class UsageError extends Error {}

// Returns the process exit code: 0 on success, 1 when the config has errors or apply failed, 2 on
// usage errors.
export async function run(
  argv: string[],
  io: Io,
  createTransport = defaultTransport,
): Promise<number> {
  try {
    return await dispatch(argv, io, createTransport);
  } catch (e) {
    if (
      e instanceof UsageError ||
      (e instanceof TypeError && "code" in e && String(e.code).startsWith("ERR_PARSE_ARGS"))
    ) {
      io.stderr(`error: ${e.message}\n\n${USAGE}`);
      return 2;
    }
    throw e;
  }
}

const OPTIONS = {
  env: { type: "string" },
  format: { type: "string", default: "text" },
  "config-dir": { type: "string", default: "config" },
  function: { type: "string" },
  local: { type: "boolean", default: false },
  "git-sha": { type: "string" },
  actor: { type: "string" },
  help: { type: "boolean", short: "h", default: false },
} as const;

type RemoteOptions = {
  env?: string;
  function?: string;
  local: boolean;
  "git-sha"?: string;
  actor?: string;
};

async function dispatch(
  argv: string[],
  io: Io,
  createTransport: TransportFactory,
): Promise<number> {
  const { positionals, values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: OPTIONS,
  });
  const [command, ...rest] = positionals;
  if (values.help || command === "help") {
    io.stdout(USAGE);
    return 0;
  }
  if (!command) throw new UsageError("missing command");
  if (rest.length > 0) throw new UsageError(`unexpected arguments: ${rest.join(" ")}`);
  const format = values.format as Format | "json";
  if (!["text", "markdown", "json"].includes(format))
    throw new UsageError(`unknown format "${format}"`);

  const configDir = resolve(io.cwd, values["config-dir"]);
  if (command === "init") return init(configDir, io);
  if (!(await isDirectory(configDir)))
    throw new UsageError(`config directory not found: ${configDir}`);
  const files = await readConfigDir(configDir);

  if (command === "validate") return validate(files, values.env, io);
  if (command !== "diff" && command !== "apply")
    throw new UsageError(`unknown command "${command}"`);
  return planOrApply(command, files, values, format, io, createTransport);
}

async function init(configDir: string, io: Io): Promise<number> {
  const path = join(configDir, RETENTION_JOB_FILE);
  for (const existing of [path, path.replace(/\.yaml$/, ".yml")]) {
    if (await exists(existing)) {
      io.stdout(`${relative(io.cwd, existing)}: exists, left as it is\n`);
      return 0;
    }
  }
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, retentionJobFile());
  io.stdout(`${relative(io.cwd, path)}: written\n`);
  return 0;
}

function validate(files: ConfigFiles, only: string | undefined, io: Io): number {
  const envs = only ? [only] : listEnvironments(files);
  if (envs.length === 0) {
    io.stderr("error: no environments found under envs/\n");
    return 1;
  }
  let failed = false;
  for (const env of envs) {
    const result = loadConfig(files, env);
    if (result.ok) {
      const { jobs, pipelines, destinations } = result.state;
      io.stdout(
        `${env}: ok (${jobs.length} jobs, ${pipelines.length} pipelines, ${destinations.length} notification destinations)\n`,
      );
    } else {
      failed = true;
      io.stdout(`${env}: ${result.errors.length} error(s)\n${renderErrors(result.errors, "text")}`);
    }
  }
  return failed ? 1 : 0;
}

async function planOrApply(
  command: "diff" | "apply",
  files: ConfigFiles,
  values: RemoteOptions,
  format: Format | "json",
  io: Io,
  createTransport: TransportFactory,
): Promise<number> {
  const env = values.env;
  if (!env) throw new UsageError(`${command} requires --env`);
  if (values.local && values.function)
    throw new UsageError("--local and --function cannot be combined");
  const functionName =
    values.function ?? `job-jockey-${env}-config-${command === "diff" ? "plan" : "apply"}`;
  const transport = createTransport({
    local: values.local,
    functionName,
    env: { ...io.env, ENV_NAME: env },
  });

  let result: ConfigResult;
  if (command === "diff") {
    result = await transport.plan(files);
  } else {
    const gitSha = values["git-sha"];
    const actor = values.actor;
    if (!gitSha || !actor) throw new UsageError("apply requires --git-sha and --actor");
    result = await transport.apply(files, { gitSha, actor });
  }
  if (result.env !== env)
    throw new Error(`the config service serves "${result.env}", not "${env}"`);
  io.stdout(format === "json" ? `${JSON.stringify(result, null, 2)}\n` : render(result, format));
  return result.ok ? 0 : 1;
}

export function render(result: ConfigResult, format: Format): string {
  if (result.errors.length > 0) return ensureNewline(renderErrors(result.errors, format));
  const parts = [renderPlan(result.plan ?? { changes: [] }, format).trimEnd()];
  if (result.mode === "apply") {
    parts.push(
      result.revisionId ? `Applied as revision ${result.revisionId}.` : "Nothing to apply.",
    );
    const sync = result.sync;
    if (sync) {
      parts.push(
        `Scheduler: ${sync.created.length} created, ${sync.updated.length} updated, ${sync.deleted.length} deleted, ${sync.failed.length} failed.`,
      );
      for (const f of sync.failed)
        parts.push(
          `${format === "markdown" ? "- " : "error: "}${f.action} ${f.name}: ${f.message}`,
        );
    }
  }
  return `${parts.join("\n\n")}\n`;
}

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

const isDirectory = (path: string) =>
  stat(path).then(
    (s) => s.isDirectory(),
    () => false,
  );

const ensureNewline = (s: string) => (s.endsWith("\n") ? s : `${s}\n`);
