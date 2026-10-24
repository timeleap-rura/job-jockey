// Formatting shared by the screens.
import type { NodeStatus } from "./data.ts";

export const ACTIVE = ["PENDING", "RUNNING"] as const;
export const isActive = (status: NodeStatus) => (ACTIVE as readonly string[]).includes(status);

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

export const statusTone = (status: NodeStatus) => {
  switch (status) {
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

export const formatTime = (iso: string | null) => (iso ? dateTime.format(new Date(iso)) : "—");

// "1h 2m 3s"; while running, up to now.
export function formatDuration(
  startedAt: string | null,
  finishedAt: string | null,
  now = Date.now(),
): string {
  if (!startedAt) return "—";
  const end = finishedAt ? Date.parse(finishedAt) : now;
  let seconds = Math.max(0, Math.round((end - Date.parse(startedAt)) / 1000));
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
export const describeNotifications = (
  notifications: { on: string[]; destination: string; longRunningAfterSeconds?: number }[],
) =>
  notifications.length === 0
    ? "none"
    : notifications
        .map(
          (n) =>
            `${n.on
              .map((e) =>
                e === "long_running" ? `long_running (after ${n.longRunningAfterSeconds}s)` : e,
              )
              .join(", ")} → ${n.destination}`,
        )
        .join("; ");

export const describeConcurrency = (c: { policy: string; max: number; maxWaitSeconds?: number }) =>
  c.policy === "queue"
    ? `queue (max ${c.max}, waits up to ${c.maxWaitSeconds}s)`
    : `${c.policy} (max ${c.max})`;
