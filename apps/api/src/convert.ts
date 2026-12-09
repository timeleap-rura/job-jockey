// From the read models of core to the API's messages: ISO strings become Timestamps, string unions
// become enums, and null becomes unset.
import {
  type DescMessage,
  fromJson,
  type JsonObject,
  type JsonValue,
  type MessageInitShape,
} from "@bufbuild/protobuf";
import { type Timestamp, timestampFromDate, type Value, ValueSchema } from "@bufbuild/protobuf/wkt";
import type { AuditLogView, ConfigRevisionView } from "@job-jockey/core/audit";
import type { ExecutionView, JobView, ScheduleView } from "@job-jockey/core/executions";
import type { PipelineRunSummary, PipelineRunView, PipelineView } from "@job-jockey/core/pipelines";
import { pipelineRunSpanContext, traceIdOf } from "@job-jockey/core/telemetry";
import {
  ActorTypeSchema,
  type AuditLogSchema,
  ConcurrencyPolicySchema,
  type ConcurrencySchema,
  ConfigRevision_ActionSchema,
  ConfigRevision_KindSchema,
  type ConfigRevisionSchema,
  type ErrorInfoSchema,
  type ExecutionSchema,
  ExecutionStatusSchema,
  enumValue,
  type JobSchema,
  type MeSchema,
  type NodeSchema,
  NodeStatusSchema,
  NotificationEventSchema,
  type NotificationSchema,
  OverridableFieldSchema,
  PermissionSchema,
  type PipelineRunSchema,
  type PipelineSchema,
  RoleSchema,
  type ScheduleSchema,
  ScheduleTargetTypeSchema,
  TriggerRuleSchema,
  TriggerSchema,
} from "@job-jockey/proto";
import type { Principal } from "./auth.ts";

type Init<Desc extends DescMessage> = MessageInitShape<Desc>;

const ts = (iso: string | null): Timestamp | undefined =>
  iso === null ? undefined : timestampFromDate(new Date(iso));
const opt = <T>(v: T | null): T | undefined => v ?? undefined;
// google.protobuf.Value fields are messages (Struct fields are plain objects).
const json = (v: unknown): Value | undefined =>
  v === null || v === undefined ? undefined : fromJson(ValueSchema, v as JsonValue);
const object = (v: Record<string, unknown> | null): JsonObject | undefined =>
  v === null ? undefined : (v as JsonObject);

export const meOf = (p: Principal): Init<typeof MeSchema> => {
  const permissions = p.permissions.map((x) => enumValue(PermissionSchema, x));
  return p.type === "user"
    ? {
        principal: {
          case: "user",
          value: {
            id: p.id,
            username: p.username,
            ...(p.email ? { email: p.email } : {}),
            roles: p.roles.map((r) => enumValue(RoleSchema, r)),
            permissions,
          },
        },
      }
    : { principal: { case: "client", value: { id: p.id, permissions } } };
};

const errorInfoOf = (e: { error: string; cause: string | null } | null) =>
  e === null
    ? undefined
    : ({ error: e.error, cause: opt(e.cause) } satisfies Init<typeof ErrorInfoSchema>);

const concurrencyOf = (c: JobView["concurrency"]): Init<typeof ConcurrencySchema> => ({
  policy: enumValue(ConcurrencyPolicySchema, c.policy),
  max: c.max,
  maxWaitSeconds: c.maxWaitSeconds,
});

const notificationOf = (n: JobView["notifications"][number]): Init<typeof NotificationSchema> => ({
  on: n.on.map((e) => enumValue(NotificationEventSchema, e)),
  destination: n.destination,
  longRunningAfterSeconds: n.longRunningAfterSeconds,
});

const manualRunOf = (m: { overridable: string[] }) => ({
  overridable: m.overridable.map((f) => enumValue(OverridableFieldSchema, f)),
});

export const scheduleOf = (s: ScheduleView): Init<typeof ScheduleSchema> => ({
  targetType: enumValue(ScheduleTargetTypeSchema, s.targetType),
  target: s.target,
  name: s.name,
  description: opt(s.description),
  expression: s.expression,
  timezone: s.timezone,
  enabled: s.enabled,
  input: s.input as JsonObject,
  startAt: opt(s.startAt),
  endAt: opt(s.endAt),
  activationMaxMinutes: s.activation?.maxMinutes,
  activeUntil: ts(s.activeUntil),
  activatedBy: opt(s.activatedBy),
});

const targetOf = (j: JobView): Init<typeof JobSchema>["target"] => {
  const t = j.target as Record<string, never>;
  return j.runner === "lambda"
    ? { case: "lambda", value: { functionArn: t.functionArn } }
    : {
        case: "ecs",
        value: {
          clusterArn: t.clusterArn,
          taskDefinitionArn: t.taskDefinitionArn,
          containerName: t.containerName,
          subnets: t.subnets,
          securityGroups: t.securityGroups,
          assignPublicIp: t.assignPublicIp,
        },
      };
};

export const jobOf = (j: JobView): Init<typeof JobSchema> => ({
  name: j.name,
  description: opt(j.description),
  ownerTeam: j.ownerTeam,
  target: targetOf(j),
  input: j.input as JsonObject,
  timeoutSeconds: j.timeoutSeconds,
  retry: j.retry,
  concurrency: concurrencyOf(j.concurrency),
  notifications: j.notifications.map(notificationOf),
  manualRun: manualRunOf(j.manualRun),
  logGroup: opt(j.logGroup),
  schedules: j.schedules.map(scheduleOf),
  updatedAt: ts(j.updatedAt),
  runningCount: j.runningCount,
  pendingCount: j.pendingCount,
});

export const executionOf = (e: ExecutionView): Init<typeof ExecutionSchema> => ({
  id: e.id,
  job: e.job,
  trigger: enumValue(TriggerSchema, e.trigger),
  triggeredBy: e.triggeredBy,
  schedule: opt(e.schedule),
  pipelineRunId: opt(e.pipelineRunId),
  nodeId: opt(e.nodeId),
  status: enumValue(ExecutionStatusSchema, e.status),
  override: object(e.override),
  input: object(e.input),
  timeoutSeconds: opt(e.timeoutSeconds),
  error: errorInfoOf(e.error),
  output: json(e.output),
  attempts: e.attempts.map((a) => ({
    attempt: a.attempt,
    status: enumValue(ExecutionStatusSchema, a.status),
    startedAt: ts(a.startedAt),
    finishedAt: ts(a.finishedAt),
    error: errorInfoOf(a.error),
    requestId: opt(a.requestId),
    taskArn: opt(a.taskArn),
  })),
  scheduledAt: ts(e.scheduledAt),
  queuedAt: ts(e.queuedAt),
  startedAt: ts(e.startedAt),
  finishedAt: ts(e.finishedAt),
  createdAt: ts(e.createdAt),
  traceId: traceIdOf(e),
});

const nodeOf = (n: PipelineView["nodes"][number]): Init<typeof NodeSchema> => ({
  id: n.id,
  job: n.job,
  dependsOn: n.dependsOn,
  triggerRule: enumValue(TriggerRuleSchema, n.triggerRule),
  input: n.input as JsonObject,
});

export const pipelineOf = (p: PipelineView): Init<typeof PipelineSchema> => ({
  name: p.name,
  description: opt(p.description),
  ownerTeam: p.ownerTeam,
  nodes: p.nodes.map(nodeOf),
  timeoutSeconds: p.timeoutSeconds,
  concurrency: concurrencyOf(p.concurrency),
  notifications: p.notifications.map(notificationOf),
  manualRun: manualRunOf(p.manualRun),
  schedules: p.schedules.map(scheduleOf),
  updatedAt: ts(p.updatedAt),
  runningCount: p.runningCount,
  pendingCount: p.pendingCount,
});

export const pipelineRunOf = (
  r: PipelineRunSummary | PipelineRunView,
): Init<typeof PipelineRunSchema> => ({
  id: r.id,
  pipeline: r.pipeline,
  trigger: enumValue(TriggerSchema, r.trigger),
  triggeredBy: r.triggeredBy,
  schedule: opt(r.schedule),
  status: enumValue(ExecutionStatusSchema, r.status),
  retryOf: opt(r.retryOf),
  override: object(r.override),
  input: r.input as JsonObject,
  timeoutSeconds: r.timeoutSeconds,
  error: errorInfoOf(r.error),
  scheduledAt: ts(r.scheduledAt),
  startedAt: ts(r.startedAt),
  finishedAt: ts(r.finishedAt),
  createdAt: ts(r.createdAt),
  traceId: pipelineRunSpanContext(r.id).traceId,
  nodes:
    "nodes" in r
      ? r.nodes.map((n) => ({
          node: nodeOf(n),
          status: enumValue(NodeStatusSchema, n.status),
          executionId: opt(n.executionId),
          startedAt: ts(n.startedAt),
          finishedAt: ts(n.finishedAt),
        }))
      : [],
});

export const auditLogOf = (a: AuditLogView): Init<typeof AuditLogSchema> => ({
  id: a.id,
  at: ts(a.at),
  actor: a.actor,
  actorType: enumValue(ActorTypeSchema, a.actorType),
  action: a.action,
  resourceType: a.resourceType,
  resourceId: opt(a.resourceId),
  detail: json(a.detail),
});

export const configRevisionOf = (r: ConfigRevisionView): Init<typeof ConfigRevisionSchema> => ({
  id: r.id,
  gitSha: r.gitSha,
  appliedBy: r.appliedBy,
  appliedAt: ts(r.appliedAt),
  changes: r.changes.map((c) => ({
    kind: enumValue(ConfigRevision_KindSchema, c.kind),
    name: c.name,
    action: enumValue(ConfigRevision_ActionSchema, c.action),
    fields: c.fields.map((f) => ({ field: f.field, before: json(f.before), after: json(f.after) })),
  })),
});
