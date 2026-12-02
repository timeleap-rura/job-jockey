// Jobs and pipelines as files under config/ (docs/config.md), rebuilt from what the API returns:
// the applied definition, so variables are already replaced, defaults filled in, the environment's
// overrides applied and comments gone.
import type { JsonObject } from "@bufbuild/protobuf";
import {
  type Concurrency,
  ConcurrencyPolicySchema,
  type Job,
  type ManualRun,
  type Notification,
  NotificationEventSchema,
  type Pipeline,
  type Schedule,
  TriggerRuleSchema,
} from "@job-jockey/proto";
import { stringify } from "yaml";
import { lowerLabel, overridableFields, targetJson } from "./format.ts";

const API_VERSION = "job-jockey/v1";

const nonEmpty = (input: JsonObject | undefined) =>
  input && Object.keys(input).length > 0 ? input : undefined;

const metadata = (d: { name: string; ownerTeam: string; description?: string }) => ({
  name: d.name,
  ownerTeam: d.ownerTeam,
  description: d.description,
});

const concurrency = (c: Concurrency | undefined) =>
  c && {
    policy: lowerLabel(ConcurrencyPolicySchema, c.policy),
    max: c.max,
    maxWaitSeconds: c.maxWaitSeconds,
  };

// "cron(0 9 ? * MON-FRI *)" back to cron: "0 9 ? * MON-FRI *", "rate(5 minutes)" to rate.
const EXPRESSION = /^(cron|rate)\((.*)\)$/;

const schedule = (s: Schedule) => {
  const [, kind, body] = EXPRESSION.exec(s.expression) ?? [];
  return {
    name: s.name,
    description: s.description,
    ...(kind ? { [kind]: body } : { expression: s.expression }),
    timezone: s.timezone,
    enabled: s.enabled ? undefined : false,
    input: nonEmpty(s.input),
    startAt: s.startAt,
    endAt: s.endAt,
    activation:
      s.activationMaxMinutes === undefined ? undefined : { maxMinutes: s.activationMaxMinutes },
  };
};

const notification = (n: Notification) => ({
  on: n.on.map((e) => lowerLabel(NotificationEventSchema, e)),
  destination: n.destination,
  longRunningAfterSeconds: n.longRunningAfterSeconds,
});

const common = (d: {
  concurrency?: Concurrency;
  schedules: Schedule[];
  notifications: Notification[];
  manualRun?: ManualRun;
}) => {
  const overridable = overridableFields(d.manualRun);
  return {
    concurrency: concurrency(d.concurrency),
    schedules: d.schedules.length > 0 ? d.schedules.map(schedule) : undefined,
    notifications: d.notifications.length > 0 ? d.notifications.map(notification) : undefined,
    manualRun: overridable.length > 0 ? { overridable } : undefined,
  };
};

const toYaml = (value: unknown) => stringify(value, { lineWidth: 0 });

export const jobYaml = (job: Job) =>
  toYaml({
    apiVersion: API_VERSION,
    kind: "Job",
    metadata: metadata(job),
    spec: {
      runner: job.target.case,
      target: targetJson(job) ?? undefined,
      input: nonEmpty(job.input),
      timeoutSeconds: job.timeoutSeconds,
      retry:
        job.retry && job.retry.maxAttempts > 0
          ? {
              maxAttempts: job.retry.maxAttempts,
              intervalSeconds: job.retry.intervalSeconds,
              backoffRate: job.retry.backoffRate,
            }
          : undefined,
      logs: job.logGroup ? { logGroup: job.logGroup } : undefined,
      ...common(job),
    },
  });

export const pipelineYaml = (pipeline: Pipeline) =>
  toYaml({
    apiVersion: API_VERSION,
    kind: "Pipeline",
    metadata: metadata(pipeline),
    spec: {
      nodes: pipeline.nodes.map((n) => ({
        id: n.id,
        job: n.job,
        dependsOn: n.dependsOn.length > 0 ? n.dependsOn : undefined,
        triggerRule:
          n.dependsOn.length > 0 ? lowerLabel(TriggerRuleSchema, n.triggerRule) : undefined,
        input: nonEmpty(n.input),
      })),
      timeoutSeconds: pipeline.timeoutSeconds,
      ...common(pipeline),
    },
  });
