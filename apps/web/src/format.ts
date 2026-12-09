// Formatting shared by the screens: enum values by their labels, Timestamps in the viewer's time
// zone, and the definitions of jobs and pipelines in words.
import { type DescEnum, type JsonValue, toJson } from "@bufbuild/protobuf";
import { type Timestamp, timestampMs, type Value, ValueSchema } from "@bufbuild/protobuf/wkt";
import {
  type Concurrency,
  ConcurrencyPolicySchema,
  type ExecutionStatus,
  enumLabel,
  type Job,
  JobSchema,
  type ManualRun,
  type NodeStatus,
  NodeStatusSchema,
  type Notification,
  NotificationEventSchema,
  OverridableFieldSchema,
} from "@job-jockey/proto";

export const ACTIVE = ["PENDING", "RUNNING"] as const;

// The status values, with how they look (see styles.css .status-*).
export const STATUSES = [
  "PENDING",
  "RUNNING",
  "SUCCEEDED",
  "FAILED",
  "TIMED_OUT",
  "ABORTED",
  "SKIPPED",
] as const;
export type StatusLabel = (typeof STATUSES)[number];

// NodeStatus is ExecutionStatus plus UPSTREAM_FAILED, with the same numbers, so one enum labels
// both.
export const statusLabel = (status: ExecutionStatus | NodeStatus) =>
  enumLabel(NodeStatusSchema, status);

export const isActive = (status: ExecutionStatus | NodeStatus) =>
  (ACTIVE as readonly string[]).includes(statusLabel(status));

export const statusTone = (status: ExecutionStatus | NodeStatus) => {
  switch (statusLabel(status)) {
    case "SUCCEEDED":
      return "ok";
    case "FAILED":
    case "TIMED_OUT":
    case "UPSTREAM_FAILED":
      return "bad";
    case "RUNNING":
      return "active";
    default:
      return "muted";
  }
};

// As written in config/: "all_success", "long_running".
export const lowerLabel = (schema: DescEnum, value: number) =>
  enumLabel(schema, value).toLowerCase();
// As written in config/ for field names: "timeoutSeconds".
const camelLabel = (schema: DescEnum, value: number) =>
  lowerLabel(schema, value).replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());

export const overridableFields = (manualRun: ManualRun | undefined) =>
  (manualRun?.overridable ?? []).map((f) => camelLabel(OverridableFieldSchema, f));

export const runnerOf = (job: Job) => job.target.case ?? "unknown";
// The target as in config/ (functionArn, or the ECS task's cluster, definition and network).
export const targetJson = (job: Job): JsonValue => {
  const json = toJson(JobSchema, job) as Record<string, JsonValue>;
  return (job.target.case && json[job.target.case]) ?? null;
};

export const valueJson = (value: Value | undefined): JsonValue =>
  value ? toJson(ValueSchema, value) : null;

export const ms = (t: Timestamp | undefined) => (t ? Number(timestampMs(t)) : undefined);

// A log event's time of day, to the millisecond (in the viewer's time zone, like other times).
const timeOfDay = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  fractionalSecondDigits: 3,
  hour12: false,
});
export const formatLogTime = (timestamp: number) => timeOfDay.format(new Date(timestamp));

const dateTime = new Intl.DateTimeFormat(undefined, {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

// Hours and minutes only, e.g. when an activation ends (at most a day away).
const clock = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});
export const formatClock = (t: Timestamp | undefined) => {
  const at = ms(t);
  return at === undefined ? "—" : clock.format(new Date(at));
};

export const formatTime = (t: Timestamp | undefined) => {
  const at = ms(t);
  return at === undefined ? "—" : dateTime.format(new Date(at));
};

// "1h 2m 3s"; while running, up to now.
export function formatDuration(
  startedAt: Timestamp | undefined,
  finishedAt: Timestamp | undefined,
  now = Date.now(),
): string {
  const start = ms(startedAt);
  if (start === undefined) return "—";
  const end = ms(finishedAt) ?? now;
  return formatSeconds(Math.round((end - start) / 1000));
}

// "1h 2m 3s" for a number of seconds.
export function formatSeconds(total: number): string {
  let seconds = Math.max(0, Math.round(total));
  const parts: string[] = [];
  for (const [unit, size] of [
    ["h", 3600],
    ["m", 60],
  ] as const) {
    if (seconds >= size) {
      parts.push(`${Math.floor(seconds / size)}${unit}`);
      seconds %= size;
    }
  }
  if (seconds > 0 || parts.length === 0) parts.push(`${seconds}s`);
  return parts.join(" ");
}

export const formatJson = (value: unknown) => JSON.stringify(value, null, 2);

// "failure, timeout → alerts" per notification; long_running with its threshold.
export const describeNotifications = (notifications: Notification[]) =>
  notifications.length === 0
    ? "none"
    : notifications
        .map((n) => {
          const events = n.on.map((e) => {
            const label = lowerLabel(NotificationEventSchema, e);
            return label === "long_running"
              ? `long_running (after ${n.longRunningAfterSeconds}s)`
              : label;
          });
          return `${events.join(", ")} → ${n.destination}`;
        })
        .join("; ");

export const describeConcurrency = (c: Concurrency | undefined) => {
  if (!c) return "—";
  const policy = lowerLabel(ConcurrencyPolicySchema, c.policy);
  return policy === "queue"
    ? `queue (max ${c.max}, waits up to ${c.maxWaitSeconds}s)`
    : `${policy} (max ${c.max})`;
};
