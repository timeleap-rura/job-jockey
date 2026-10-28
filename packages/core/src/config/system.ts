// Jobs that job-jockey runs for itself (docs/design.md §2.8). Their files live in config/ like any
// other job: `jojo init` writes them once, and config-apply / config-plan refuse a config without
// them, so a deployment cannot silently stop archiving.
import { stringify } from "yaml";
import type { ConfigError, DesiredState } from "./model.ts";

export const RETENTION_JOB = "job-jockey-retention";
export const RETENTION_JOB_FILE = `jobs/${RETENTION_JOB}.yaml`;

export type SystemJobTargets = {
  // Unset where the retention Lambda is not deployed (the local stack).
  retentionFunctionArn: string | null;
};

// The file `jojo init` writes. The variables resolve to the function the stack deploys in each
// environment (infra/modules/retention).
export function retentionJobFile(): string {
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
      target: {
        functionArn:
          "arn:aws:lambda:ap-northeast-1:${AWS_ACCOUNT_ID}:function:job-jockey-${ENV}-retention",
      },
      // The function's timeout. It stops a minute before, and the next run picks up the rest.
      timeoutSeconds: 900,
      concurrency: { policy: "skip", max: 1 },
      schedules: [{ name: "daily", cron: "0 3 * * ? *", timezone: "Asia/Tokyo" }],
    },
  });
}

// Any job may run retention, under any name; there just has to be one in this environment.
export function checkSystemJobs(state: DesiredState, targets: SystemJobTargets): ConfigError[] {
  const arn = targets.retentionFunctionArn;
  if (!arn) return [];
  const runsRetention = state.jobs.some(
    (j) => j.runner === "lambda" && j.target.functionArn === arn,
  );
  if (runsRetention) return [];
  return [
    {
      file: RETENTION_JOB_FILE,
      path: "",
      message: `no job runs the retention Lambda ${arn}, so old executions would never be archived; run \`jojo init\` to add ${RETENTION_JOB_FILE}`,
    },
  ];
}
