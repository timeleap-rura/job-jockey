// Jobs that job-jockey runs for itself (docs/design.md §2.8). config-apply adds their files to the
// config it is given, so that a fresh deployment runs them without anything in config/. A file of
// the same name in config/ replaces the default entirely (to change its schedule, add notifications
// or disable it in an environment).
import { stringify } from "yaml";
import type { ConfigFiles } from "./load.ts";

export const RETENTION_JOB = "job-jockey-retention";

export type SystemJobTargets = {
  // Unset where the retention Lambda is not deployed (the local stack).
  retentionFunctionArn: string | null;
};

export function withSystemJobs(files: ConfigFiles, targets: SystemJobTargets): ConfigFiles {
  const system: ConfigFiles = {};
  if (targets.retentionFunctionArn) {
    system[`jobs/${RETENTION_JOB}.yaml`] = retentionJob(targets.retentionFunctionArn);
  }
  const result = { ...files };
  for (const [path, content] of Object.entries(system)) {
    const base = path.replace(/\.yaml$/, "");
    if (!(`${base}.yaml` in files) && !(`${base}.yml` in files)) result[path] = content;
  }
  return result;
}

function retentionJob(functionArn: string): string {
  return stringify({
    apiVersion: "job-jockey/v1",
    kind: "Job",
    metadata: {
      name: RETENTION_JOB,
      ownerTeam: "job-jockey",
      description:
        "Archives and deletes old executions and pipeline runs, and old Idempotency-Keys",
    },
    spec: {
      runner: "lambda",
      target: { functionArn },
      // The function's timeout. It stops a minute before, and the next run picks up the rest.
      timeoutSeconds: 900,
      concurrency: { policy: "skip", max: 1 },
      schedules: [{ name: "daily", cron: "0 3 * * ? *", timezone: "Asia/Tokyo" }],
    },
  });
}
