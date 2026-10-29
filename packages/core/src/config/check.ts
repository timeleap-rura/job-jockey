// Checks against the AWS account that config-apply runs in (docs/design.md §2.3, §4): every job
// target exists in the same account and region and is tagged as managed, ECS tasks only get roles
// that job-runner may pass (under /job-jockey/, not this system's own), and every notification
// secret exists. Runs at plan time too, so PRs show these errors before merge.
import type { ResourceInspector, SecretStore } from "../ports/index.ts";
import type { ConfigError, DesiredState } from "./model.ts";

export const MANAGED_TAG = "job-jockey:managed";
// IAM paths of the roles ECS jobs may use, and of this system's own roles, which they may not
// (job-runner's iam:PassRole permission in infra/modules/runner).
export const JOB_ROLE_PATH = "/job-jockey/";
export const SYSTEM_ROLE_PATH = "/job-jockey/system/";

export type CheckDeps = {
  inspector: ResourceInspector;
  secrets: SecretStore;
  accountId: string;
  region: string;
};

const CONCURRENCY = 5;

export async function checkResources(state: DesiredState, deps: CheckDeps): Promise<ConfigError[]> {
  const checks: (() => Promise<ConfigError | null>)[] = [];
  for (const job of state.jobs) {
    const file = `jobs/${job.name}.yaml`;
    if (job.runner === "lambda") {
      checks.push(() =>
        checkTarget(deps, file, "spec.target.functionArn", job.target.functionArn, true),
      );
    } else {
      checks.push(() => checkTaskDefinition(deps, file, job.target.taskDefinitionArn));
      checks.push(() =>
        checkTarget(deps, file, "spec.target.clusterArn", job.target.clusterArn, false),
      );
    }
  }
  for (const destination of state.destinations) {
    checks.push(async () =>
      (await deps.secrets.exists(destination.secretName))
        ? null
        : {
            file: `notifications/${destination.name}.yaml`,
            path: "spec.slack.webhookSecret",
            message: `secret "${destination.secretName}" does not exist`,
          },
    );
  }
  const results = await runLimited(checks, CONCURRENCY);
  return results.filter((e): e is ConfigError => e !== null);
}

async function checkTarget(
  deps: CheckDeps,
  file: string,
  path: string,
  arn: string,
  mustBeManaged: boolean,
): Promise<ConfigError | null> {
  const [, , , region, account] = arn.split(":");
  if (region !== deps.region || account !== deps.accountId) {
    return {
      file,
      path,
      message: `must be in account ${deps.accountId} and region ${deps.region}`,
    };
  }
  const tags = await deps.inspector.getTags(arn);
  if (tags === null) return { file, path, message: `${arn} does not exist` };
  if (mustBeManaged && tags[MANAGED_TAG] !== "true") {
    return { file, path, message: `${arn} must have the tag ${MANAGED_TAG}=true` };
  }
  return null;
}

async function checkTaskDefinition(
  deps: CheckDeps,
  file: string,
  arn: string,
): Promise<ConfigError | null> {
  const path = "spec.target.taskDefinitionArn";
  const error = await checkTarget(deps, file, path, arn, true);
  if (error) return error;
  const roles = await deps.inspector.getTaskRoles(arn);
  if (roles === null) return { file, path, message: `${arn} does not exist` };
  const problems = [
    roleProblem("task role", roles.taskRoleArn, deps.accountId),
    roleProblem("execution role", roles.executionRoleArn, deps.accountId),
  ].filter((p): p is string => p !== null);
  return problems.length > 0 ? { file, path, message: `${arn}: ${problems.join("; ")}` } : null;
}

// Matches the role ARN the way job-runner's policy does ("role/job-jockey/*"). Task definitions may
// name a role instead of giving its ARN; such a role has the path "/".
function roleProblem(label: string, role: string | null, accountId: string): string | null {
  if (role === null) return null;
  const [, , service, , account, resource = ""] = role.startsWith("arn:")
    ? role.split(":")
    : ["arn", "aws", "iam", "", accountId, `role/${role}`];
  if (service !== "iam" || account !== accountId || !resource.startsWith("role/")) {
    return `${label} ${role} must be a role of account ${accountId}`;
  }
  if (resource.startsWith(`role${SYSTEM_ROLE_PATH}`)) {
    return `${label} ${role} is one of job-jockey's own roles (${SYSTEM_ROLE_PATH}) and cannot be used by jobs`;
  }
  if (!resource.startsWith(`role${JOB_ROLE_PATH}`)) {
    return `${label} ${role} must be under the IAM path ${JOB_ROLE_PATH}`;
  }
  return null;
}

async function runLimited<T>(tasks: (() => Promise<T>)[], limit: number): Promise<T[]> {
  const results: T[] = Array.from({ length: tasks.length });
  let next = 0;
  const worker = async () => {
    while (next < tasks.length) {
      const index = next++;
      results[index] = await (tasks[index] as () => Promise<T>)();
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
  return results;
}
