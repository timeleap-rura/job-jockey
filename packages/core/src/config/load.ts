// Loads the config files of one environment into a DesiredState, collecting every error instead of
// stopping at the first one. Only static checks happen here; checks against AWS (ARNs exist and are
// tagged, secrets exist) run on the server at plan / apply time (check.ts).
import { parseDocument } from "yaml";
import type { z } from "zod";
import type {
  ConfigError,
  DesiredDestination,
  DesiredJob,
  DesiredPipeline,
  DesiredSchedule,
  DesiredState,
} from "./model.ts";
import {
  type DestinationDocument,
  destinationDocumentSchema,
  type EnvironmentDocument,
  environmentDocumentSchema,
  type JobDocument,
  jobDocumentSchema,
  type PipelineDocument,
  pipelineDocumentSchema,
  type ScheduleConfig,
} from "./schema.ts";

// Paths relative to the config directory, e.g. "jobs/daily-report.yaml", mapped to file contents.
export type ConfigFiles = Record<string, string>;

export type LoadResult =
  | { ok: true; state: DesiredState; errors: [] }
  | { ok: false; state: null; errors: ConfigError[] };

const DIRECTORIES = {
  jobs: jobDocumentSchema,
  pipelines: pipelineDocumentSchema,
  notifications: destinationDocumentSchema,
} as const;
type Directory = keyof typeof DIRECTORIES;

const YAML_FILE = /^(?<dir>[^/]+)\/(?<name>[^/]+)\.ya?ml$/;
const matchPath = (path: string) =>
  YAML_FILE.exec(path)?.groups as { dir: string; name: string } | undefined;

export const envFilePath = (env: string) => `envs/${env}.yaml`;

// Environments are the files under envs/.
export function listEnvironments(files: ConfigFiles): string[] {
  return Object.keys(files)
    .map(matchPath)
    .filter((g) => g?.dir === "envs")
    .map((g) => g?.name as string)
    .sort();
}

export function loadConfig(files: ConfigFiles, env: string): LoadResult {
  const errors: ConfigError[] = [];
  const envDoc = loadEnvironment(files, env, errors);
  // Nothing else can be checked without the environment's variables.
  if (!envDoc) return { ok: false, state: null, errors };
  const variables = { ...envDoc.spec.variables, ENV: env };

  const docs = { jobs: [] as JobDocument[], pipelines: [] as PipelineDocument[] };
  const destinations: DestinationDocument[] = [];
  const fileOf = new Map<object, string>();

  for (const path of Object.keys(files).sort()) {
    const loaded = loadDocument(path, files[path] as string, variables, errors);
    if (!loaded) continue;
    fileOf.set(loaded.doc, path);
    if (loaded.dir === "notifications") destinations.push(loaded.doc as DestinationDocument);
    else docs[loaded.dir].push(loaded.doc as never);
  }

  checkDuplicates([...docs.jobs], "job", fileOf, errors);
  checkDuplicates([...docs.pipelines], "pipeline", fileOf, errors);
  checkDuplicates(destinations, "notification destination", fileOf, errors);

  const overrides = envDoc.spec;
  const envPath = envFilePath(env);
  const jobs = applyOverrides(docs.jobs, overrides.jobs, "jobs", envPath, errors);
  const pipelines = applyOverrides(
    docs.pipelines,
    overrides.pipelines,
    "pipelines",
    envPath,
    errors,
  );

  const destinationNames = new Set(destinations.map((d) => d.metadata.name));
  const jobNames = new Set(jobs.map((j) => j.metadata.name));
  for (const doc of [...jobs, ...pipelines]) {
    const file = fileOf.get(doc) as string;
    checkSchedules(doc.spec.schedules, file, errors);
    checkNotifications(doc.spec.notifications, destinationNames, file, errors);
  }
  for (const doc of pipelines) checkNodes(doc, jobNames, fileOf.get(doc) as string, errors);

  if (errors.length > 0) return { ok: false, state: null, errors };
  return {
    ok: true,
    errors: [],
    state: {
      env,
      jobs: jobs.map(toDesiredJob),
      pipelines: pipelines.map(toDesiredPipeline),
      destinations: destinations.map(toDesiredDestination),
    },
  };
}

// One document outside envs/, or undefined when it is not one or has errors (pushed to `errors`).
function loadDocument(
  path: string,
  content: string,
  variables: Record<string, string>,
  errors: ConfigError[],
) {
  const match = matchPath(path);
  if (!match) {
    if (/\.ya?ml$/.test(path)) errors.push(fileError(path, "unexpected YAML file location"));
    return undefined;
  }
  if (match.dir === "envs") return undefined;
  if (!(match.dir in DIRECTORIES)) {
    errors.push(fileError(path, `unknown directory "${match.dir}"`));
    return undefined;
  }
  const dir = match.dir as Directory;
  const raw = parseYaml(path, content, errors);
  if (raw === undefined) return undefined;
  const variableErrors: ConfigError[] = [];
  const substituted = substitute(raw, variables, path, variableErrors);
  errors.push(...variableErrors);
  // A value with an undefined variable would also fail its own format check; report it once.
  const reported = new Set(variableErrors.map((e) => e.path));
  const doc = parseWith(DIRECTORIES[dir], substituted, path, errors, reported);
  if (!doc) return undefined;
  if (doc.metadata.name !== match.name) {
    errors.push({
      file: path,
      path: "metadata.name",
      message: `must match the file name "${match.name}"`,
    });
    return undefined;
  }
  return { dir, doc };
}

function loadEnvironment(
  files: ConfigFiles,
  env: string,
  errors: ConfigError[],
): EnvironmentDocument | null {
  const path = envFilePath(env);
  const content = files[path];
  if (content === undefined) {
    errors.push(fileError(path, `environment "${env}" is not defined`));
    return null;
  }
  const raw = parseYaml(path, content, errors);
  if (raw === undefined) return null;
  const doc = parseWith(environmentDocumentSchema, raw, path, errors);
  if (doc && doc.metadata.name !== env) {
    errors.push({ file: path, path: "metadata.name", message: `must be "${env}"` });
    return null;
  }
  return doc;
}

function parseYaml(path: string, content: string, errors: ConfigError[]): unknown {
  const doc = parseDocument(content);
  if (doc.errors.length > 0) {
    for (const e of doc.errors) errors.push(fileError(path, e.message));
    return undefined;
  }
  return doc.toJS();
}

function parseWith<T extends z.ZodType>(
  schema: T,
  value: unknown,
  file: string,
  errors: ConfigError[],
  skipPaths: Set<string> = new Set(),
): z.infer<T> | null {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  for (const issue of result.error.issues) {
    const path = issue.path.join(".");
    if (!skipPaths.has(path)) errors.push({ file, path, message: issue.message });
  }
  return null;
}

const VARIABLE = /\$(\$?)\{([A-Za-z0-9_]+)\}/g;

// Replaces ${NAME} in every string with the environment's variables. "$${NAME}" is a literal "${NAME}".
function substitute(
  value: unknown,
  variables: Record<string, string>,
  file: string,
  errors: ConfigError[],
  path: string[] = [],
): unknown {
  if (typeof value === "string") {
    return value.replace(VARIABLE, (whole, escaped: string, name: string) => {
      if (escaped) return whole.slice(1);
      const replacement = variables[name];
      if (replacement === undefined) {
        errors.push({ file, path: path.join("."), message: `undefined variable "${name}"` });
        return whole;
      }
      return replacement;
    });
  }
  if (Array.isArray(value)) {
    return value.map((v, i) => substitute(v, variables, file, errors, [...path, String(i)]));
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [
        k,
        substitute(v, variables, file, errors, [...path, k]),
      ]),
    );
  }
  return value;
}

function checkDuplicates(
  docs: { metadata: { name: string } }[],
  label: string,
  fileOf: Map<object, string>,
  errors: ConfigError[],
) {
  const seen = new Map<string, string>();
  for (const doc of docs) {
    const file = fileOf.get(doc) as string;
    const first = seen.get(doc.metadata.name);
    if (first) {
      errors.push({
        file,
        path: "metadata.name",
        message: `${label} "${doc.metadata.name}" is also defined in ${first}`,
      });
    } else {
      seen.set(doc.metadata.name, file);
    }
  }
}

type Overrides = Record<
  string,
  { enabled?: boolean; schedules?: Record<string, { enabled: boolean }> }
>;

// Drops resources disabled in the environment and applies per-schedule `enabled` overrides.
function applyOverrides<T extends JobDocument | PipelineDocument>(
  docs: T[],
  overrides: Overrides,
  key: "jobs" | "pipelines",
  envPath: string,
  errors: ConfigError[],
): T[] {
  const byName = new Map(docs.map((d) => [d.metadata.name, d]));
  for (const [name, override] of Object.entries(overrides)) {
    const doc = byName.get(name);
    if (!doc) {
      errors.push({
        file: envPath,
        path: `spec.${key}.${name}`,
        message: `unknown ${key.slice(0, -1)} "${name}"`,
      });
      continue;
    }
    for (const scheduleName of Object.keys(override.schedules ?? {})) {
      if (!doc.spec.schedules.some((s) => s.name === scheduleName)) {
        errors.push({
          file: envPath,
          path: `spec.${key}.${name}.schedules.${scheduleName}`,
          message: `unknown schedule "${scheduleName}"`,
        });
      }
    }
  }
  return docs
    .filter((d) => overrides[d.metadata.name]?.enabled !== false)
    .map((d) => {
      const scheduleOverrides = overrides[d.metadata.name]?.schedules;
      if (!scheduleOverrides) return d;
      const schedules = d.spec.schedules.map((s) => ({
        ...s,
        enabled: scheduleOverrides[s.name]?.enabled ?? s.enabled,
      }));
      return { ...d, spec: { ...d.spec, schedules } };
    });
}

function checkNotifications(
  notifications: { destination: string }[],
  destinationNames: Set<string>,
  file: string,
  errors: ConfigError[],
) {
  notifications.forEach((n, i) => {
    if (!destinationNames.has(n.destination)) {
      errors.push({
        file,
        path: `spec.notifications.${i}.destination`,
        message: `unknown notification destination "${n.destination}"`,
      });
    }
  });
}

function checkSchedules(schedules: ScheduleConfig[], file: string, errors: ConfigError[]) {
  const seen = new Set<string>();
  schedules.forEach((s, i) => {
    if (seen.has(s.name)) {
      errors.push({
        file,
        path: `spec.schedules.${i}.name`,
        message: `duplicate schedule "${s.name}"`,
      });
    }
    seen.add(s.name);
    if (s.startAt && s.endAt && Date.parse(s.startAt) >= Date.parse(s.endAt)) {
      errors.push({ file, path: `spec.schedules.${i}.endAt`, message: "must be after startAt" });
    }
  });
}

function checkNodes(
  doc: PipelineDocument,
  jobNames: Set<string>,
  file: string,
  errors: ConfigError[],
) {
  const nodes = doc.spec.nodes;
  const ids = new Set<string>();
  nodes.forEach((node, i) => {
    if (ids.has(node.id)) {
      errors.push({ file, path: `spec.nodes.${i}.id`, message: `duplicate node "${node.id}"` });
    }
    ids.add(node.id);
    if (!jobNames.has(node.job)) {
      errors.push({
        file,
        path: `spec.nodes.${i}.job`,
        message: `unknown job "${node.job}" (or it is disabled in this environment)`,
      });
    }
  });
  nodes.forEach((node, i) => {
    node.dependsOn.forEach((dep, j) => {
      if (!ids.has(dep)) {
        errors.push({
          file,
          path: `spec.nodes.${i}.dependsOn.${j}`,
          message: `unknown node "${dep}"`,
        });
      }
    });
    if (node.triggerRule !== "all_success" && node.dependsOn.length === 0) {
      errors.push({
        file,
        path: `spec.nodes.${i}.triggerRule`,
        message: "only applies to nodes with dependsOn",
      });
    }
  });
  const cycle = findCycle(nodes);
  if (cycle) {
    errors.push({ file, path: "spec.nodes", message: `dependency cycle: ${cycle.join(" -> ")}` });
  }
}

// Returns the node ids of one cycle (first id repeated at the end), or null if the graph is a DAG.
export function findCycle(nodes: { id: string; dependsOn: string[] }[]): string[] | null {
  const deps = new Map(nodes.map((n) => [n.id, n.dependsOn]));
  const state = new Map<string, "visiting" | "done">();
  const stack: string[] = [];
  const visit = (id: string): string[] | null => {
    if (state.get(id) === "done" || !deps.has(id)) return null;
    if (state.get(id) === "visiting") return [...stack.slice(stack.indexOf(id)), id];
    state.set(id, "visiting");
    stack.push(id);
    for (const dep of deps.get(id) ?? []) {
      const cycle = visit(dep);
      if (cycle) return cycle;
    }
    stack.pop();
    state.set(id, "done");
    return null;
  };
  for (const { id } of nodes) {
    const cycle = visit(id);
    if (cycle) return cycle;
  }
  return null;
}

const toDesiredSchedule = (s: ScheduleConfig): DesiredSchedule => ({
  name: s.name,
  description: s.description ?? null,
  expression:
    s.cron !== undefined ? `cron(${s.cron.trim().split(/\s+/).join(" ")})` : `rate(${s.rate})`,
  timezone: s.timezone,
  enabled: s.enabled,
  input: s.input,
  startAt: s.startAt ? new Date(s.startAt).toISOString() : null,
  endAt: s.endAt ? new Date(s.endAt).toISOString() : null,
  activation: s.activation ?? null,
});

function toDesiredJob(doc: JobDocument): DesiredJob {
  const { spec, metadata } = doc;
  const common = {
    name: metadata.name,
    description: metadata.description ?? null,
    ownerTeam: metadata.ownerTeam,
    defaultInput: spec.input,
    timeoutSec: spec.timeoutSeconds,
    retry: spec.retry,
    concurrency: spec.concurrency,
    notifications: spec.notifications,
    logConfig: spec.logs ?? null,
    manualRun: spec.manualRun,
    schedules: spec.schedules.map(toDesiredSchedule),
  };
  return spec.runner === "lambda"
    ? { ...common, runner: "lambda", target: spec.target }
    : { ...common, runner: "ecs", target: spec.target };
}

const toDesiredPipeline = ({ metadata, spec }: PipelineDocument): DesiredPipeline => ({
  name: metadata.name,
  description: metadata.description ?? null,
  ownerTeam: metadata.ownerTeam,
  nodes: spec.nodes,
  timeoutSec: spec.timeoutSeconds,
  concurrency: spec.concurrency,
  notifications: spec.notifications,
  manualRun: spec.manualRun,
  schedules: spec.schedules.map(toDesiredSchedule),
});

const toDesiredDestination = ({ metadata, spec }: DestinationDocument): DesiredDestination => ({
  name: metadata.name,
  type: "slack_webhook",
  secretName: spec.slack.webhookSecret,
  channelLabel: spec.slack.channelLabel ?? null,
});

const fileError = (file: string, message: string): ConfigError => ({ file, path: "", message });
