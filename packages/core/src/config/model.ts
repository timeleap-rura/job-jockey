// The desired state for one environment, resolved from the config files. This is what gets compared
// with the database and applied.
import type { EcsTarget, LambdaTarget } from "./schema.ts";

export type NotificationEvent = "failure" | "success" | "timeout" | "skipped" | "long_running";
export type Notification = {
  on: NotificationEvent[];
  destination: string;
  longRunningAfterSeconds?: number;
};
// maxWaitSeconds is set for (and only for) policy: queue.
export type Concurrency = {
  policy: "allow" | "skip" | "queue";
  max: number;
  maxWaitSeconds?: number;
};
export type ManualRun = { overridable: ("input" | "timeoutSeconds")[] };

export type DesiredSchedule = {
  name: string;
  description: string | null;
  // EventBridge Scheduler expression, e.g. "cron(0 9 ? * MON-FRI *)" or "rate(5 minutes)".
  expression: string;
  timezone: string;
  enabled: boolean;
  input: Record<string, unknown>;
  startAt: string | null;
  endAt: string | null;
  // Set when operators may turn the schedule on for a while (schema.ts activationSchema).
  activation: { maxMinutes: number } | null;
};

type JobCommon = {
  name: string;
  description: string | null;
  ownerTeam: string;
  defaultInput: Record<string, unknown>;
  timeoutSec: number;
  retry: { maxAttempts: number; intervalSeconds: number; backoffRate: number };
  concurrency: Concurrency;
  notifications: Notification[];
  logConfig: { logGroup: string } | null;
  manualRun: ManualRun;
  schedules: DesiredSchedule[];
};

export type DesiredJob =
  | (JobCommon & { runner: "lambda"; target: LambdaTarget })
  | (JobCommon & { runner: "ecs"; target: EcsTarget });

export type PipelineNode = {
  id: string;
  job: string;
  dependsOn: string[];
  triggerRule: "all_success" | "all_done" | "one_failed";
  input: Record<string, unknown>;
};

export type DesiredPipeline = {
  name: string;
  description: string | null;
  ownerTeam: string;
  nodes: PipelineNode[];
  timeoutSec: number;
  concurrency: Concurrency;
  notifications: Notification[];
  manualRun: ManualRun;
  schedules: DesiredSchedule[];
};

export type DesiredDestination = {
  name: string;
  type: "slack_webhook";
  secretName: string;
  channelLabel: string | null;
};

export type DesiredState = {
  env: string;
  jobs: DesiredJob[];
  pipelines: DesiredPipeline[];
  destinations: DesiredDestination[];
};

export type ConfigError = {
  file: string;
  // Dotted path inside the document, empty for errors about the whole file.
  path: string;
  message: string;
};
