// Checks against the AWS account that config-apply runs in (docs/design.md §2.3, §4): every job
// target exists in the same account and region and is tagged as managed, and every notification
// secret exists. Runs at plan time too, so PRs show these errors before merge.
import type { ResourceInspector, SecretStore } from "../ports/index.ts";
import type { ConfigError, DesiredState } from "./model.ts";

export const MANAGED_TAG = "job-scheduler:managed";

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
      checks.push(() =>
        checkTarget(
          deps,
          file,
          "spec.target.taskDefinitionArn",
          job.target.taskDefinitionArn,
          true,
        ),
      );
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

async function runLimited<T>(tasks: (() => Promise<T>)[], limit: number): Promise<T[]> {
  const results: T[] = new Array(tasks.length);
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
