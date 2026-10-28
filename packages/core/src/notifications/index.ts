// Slack notifications (docs/design.md §2.7): finished executions and pipeline runs, and runs that
// have been running long, become messages on the notification queue; the notifier Lambda posts them
// to each destination's Incoming Webhook.
//
// Producers sweep the database rather than react to one event, so every way a run can end (the
// job-runner, stops, the reconciler, queue timeouts) is covered by the same code. A run is claimed
// with a conditional update before its messages are queued, so it is notified once even when
// several producers sweep at the same time; if queueing fails, the claim is released.
//
// The same sweep records the span of each finished execution and pipeline run (docs/design.md
// §2.11): it sees every run once, however it ended.
import type { SpanContext } from "@opentelemetry/api";
import { and, asc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import type { Notification, NotificationEvent } from "../config/model.ts";
import type { Db } from "../db/client.ts";
import {
  executions,
  jobs,
  notificationDestinations,
  pipelineRuns,
  pipelines,
} from "../db/schema.ts";
import type { ExecutionErrorInfo, ExecutionStatus } from "../executions/model.ts";
import type { EventQueue } from "../ports/index.ts";
import {
  executionSpanContext,
  ms,
  pipelineRunSpanContext,
  recordSpan,
  type SpanRecord,
  traceparentOf,
} from "../telemetry/spans.ts";

export type NotificationDeps = { db: Db; queue: EventQueue; consoleUrl: string };

export type NotificationMessage = {
  destination: string;
  // Secrets Manager secret holding the webhook URL.
  secretName: string;
  event: NotificationEvent;
  subject: { type: "execution" | "pipeline_run"; id: string; name: string };
  // The webhook request body.
  slack: { text: string };
  // The span of the subject, for the notifier's span (docs/design.md §2.11).
  traceparent?: string;
};

export type SweepResult = { claimed: number; queued: number };

const EVENT_OF: Partial<Record<ExecutionStatus, NotificationEvent>> = {
  SUCCEEDED: "success",
  FAILED: "failure",
  TIMED_OUT: "timeout",
  SKIPPED: "skipped",
  // ABORTED: stopped by someone (or with its pipeline run), which is not notified.
};

const EMOJI: Record<NotificationEvent, string> = {
  success: ":white_check_mark:",
  failure: ":x:",
  timeout: ":hourglass:",
  skipped: ":fast_forward:",
  long_running: ":snail:",
};

const MAX_CAUSE = 500;

type Subject = {
  type: "execution" | "pipeline_run";
  id: string;
  name: string;
  status: ExecutionStatus;
  error: ExecutionErrorInfo | null;
  startedAt: Date | null;
  finishedAt: Date | null;
  // For executions that are pipeline nodes.
  node?: string | null;
  notifications: Notification[];
  spanContext: SpanContext;
  // The subject's own span, recorded once it is claimed as finished.
  span?: SpanRecord;
};

const duration = (from: Date | null, to: Date) => {
  if (!from) return null;
  const seconds = Math.round((to.getTime() - from.getTime()) / 1000);
  return seconds < 120 ? `${seconds}s` : `${Math.round(seconds / 60)}m`;
};

// Escapes what Slack's mrkdwn treats as control characters.
const escapeMrkdwn = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function messageText(
  subject: Subject,
  event: NotificationEvent,
  consoleUrl: string,
  now: Date,
): string {
  const kind = subject.type === "execution" ? "Job" : "Pipeline";
  const what =
    event === "long_running"
      ? `has been running for ${duration(subject.startedAt, now)}`
      : `${subject.status}${subject.finishedAt ? ` after ${duration(subject.startedAt, subject.finishedAt) ?? "0s"}` : ""}`;
  const node = subject.node ? ` (pipeline node ${escapeMrkdwn(subject.node)})` : "";
  const path = subject.type === "execution" ? "executions" : "pipeline-runs";
  const lines = [`${EMOJI[event]} ${kind} *${escapeMrkdwn(subject.name)}*${node} ${what}`];
  if (subject.error && event !== "success" && event !== "long_running") {
    const cause = subject.error.cause ? `: ${subject.error.cause.slice(0, MAX_CAUSE)}` : "";
    lines.push(`>${escapeMrkdwn(`${subject.error.error}${cause}`).replace(/\n/g, "\n>")}`);
  }
  lines.push(`<${consoleUrl}/${path}/${subject.id}|Open in the console>`);
  return lines.join("\n");
}

async function messagesFor(
  db: Db,
  subjects: Subject[],
  eventOf: (s: Subject) => NotificationEvent[],
  consoleUrl: string,
  now: Date,
): Promise<NotificationMessage[]> {
  const wanted = subjects.flatMap((s) =>
    eventOf(s).flatMap((event) =>
      s.notifications
        .filter((n) => n.on.includes(event))
        .map((n) => ({ subject: s, event, destination: n.destination })),
    ),
  );
  if (wanted.length === 0) return [];
  const destinations = new Map(
    (
      await db
        .select()
        .from(notificationDestinations)
        .where(
          inArray(notificationDestinations.name, [...new Set(wanted.map((w) => w.destination))]),
        )
    ).map((d) => [d.name, d]),
  );
  return wanted.flatMap(({ subject, event, destination }) => {
    const found = destinations.get(destination);
    // Removed from the config since.
    if (!found) return [];
    return [
      {
        destination,
        secretName: found.secretName,
        event,
        subject: { type: subject.type, id: subject.id, name: subject.name },
        slack: { text: messageText(subject, event, consoleUrl, now) },
        traceparent: traceparentOf(subject.spanContext),
      },
    ];
  });
}

// Queues the notifications of finished executions and pipeline runs that are not notified yet.
// Claiming is a conditional UPDATE: of two sweeps at once, the later one claims nothing again
// (PostgreSQL re-checks notified_at once the first commits; Aurora DSQL rejects it at commit, and
// the statement is retried, db/client.ts).
export async function queueFinishedNotifications(
  deps: NotificationDeps,
  { now = new Date(), limit = 100 }: { now?: Date; limit?: number } = {},
): Promise<SweepResult> {
  const { db } = deps;
  const claimedExecutions = await db
    .update(executions)
    .set({ notifiedAt: now })
    .where(
      and(
        inArray(
          executions.id,
          db
            .select({ id: executions.id })
            .from(executions)
            .where(and(isNull(executions.notifiedAt), isNotNull(executions.finishedAt)))
            .orderBy(asc(executions.finishedAt))
            .limit(limit),
        ),
        isNull(executions.notifiedAt),
      ),
    )
    .returning({ id: executions.id });
  const claimedRuns = await db
    .update(pipelineRuns)
    .set({ notifiedAt: now })
    .where(
      and(
        inArray(
          pipelineRuns.id,
          db
            .select({ id: pipelineRuns.id })
            .from(pipelineRuns)
            .where(and(isNull(pipelineRuns.notifiedAt), isNotNull(pipelineRuns.finishedAt)))
            .orderBy(asc(pipelineRuns.finishedAt))
            .limit(limit),
        ),
        isNull(pipelineRuns.notifiedAt),
      ),
    )
    .returning({ id: pipelineRuns.id });

  const executionIds = claimedExecutions.map((r) => r.id);
  const runIds = claimedRuns.map((r) => r.id);
  const release = async () => {
    if (executionIds.length > 0) {
      await db
        .update(executions)
        .set({ notifiedAt: null })
        .where(and(inArray(executions.id, executionIds), eq(executions.notifiedAt, now)));
    }
    if (runIds.length > 0) {
      await db
        .update(pipelineRuns)
        .set({ notifiedAt: null })
        .where(and(inArray(pipelineRuns.id, runIds), eq(pipelineRuns.notifiedAt, now)));
    }
  };
  try {
    const subjects = [
      ...(await executionSubjects(db, executionIds)),
      ...(await runSubjects(db, runIds)),
    ];
    const messages = await messagesFor(
      db,
      subjects,
      (s) => {
        const event = EVENT_OF[s.status];
        return event ? [event] : [];
      },
      deps.consoleUrl,
      now,
    );
    if (messages.length > 0) await deps.queue.send(messages);
    for (const subject of subjects) if (subject.span) recordSpan(subject.span);
    return { claimed: subjects.length, queued: messages.length };
  } catch (e) {
    await release();
    throw e;
  }
}

async function executionSubjects(db: Db, ids: string[]): Promise<Subject[]> {
  if (ids.length === 0) return [];
  const rows = await db
    .select({ execution: executions, name: jobs.name, notifications: jobs.notifications })
    .from(executions)
    .innerJoin(jobs, eq(jobs.id, executions.jobId))
    .where(inArray(executions.id, ids));
  return rows.map(({ execution: e, name, notifications }) => {
    const spanContext = executionSpanContext(e);
    return {
      type: "execution",
      id: e.id,
      name,
      status: e.status,
      error: e.error as ExecutionErrorInfo | null,
      startedAt: e.startedAt,
      finishedAt: e.finishedAt,
      node: e.nodeId,
      notifications: notifications as Notification[],
      spanContext,
      span: {
        name: "execution",
        parent: e.pipelineRunId ? pipelineRunSpanContext(e.pipelineRunId) : null,
        self: spanContext,
        start: e.createdAt,
        end: e.finishedAt ?? e.updatedAt,
        attributes: {
          "jobjockey.execution.id": e.id,
          "jobjockey.job": name,
          "jobjockey.trigger": e.trigger,
          "jobjockey.status": e.status,
          "jobjockey.pipeline_run.node": e.nodeId,
          "jobjockey.attempts": (e.attempts as unknown[]).length,
          "jobjockey.schedule_lag_ms": ms(e.scheduledAt, e.startedAt),
          "jobjockey.queue_wait_ms": ms(e.queuedAt, e.startedAt),
        },
        error: failed(e.status) ? (e.error as ExecutionErrorInfo | null) : null,
      },
    };
  });
}

async function runSubjects(db: Db, ids: string[]): Promise<Subject[]> {
  if (ids.length === 0) return [];
  const rows = await db
    .select({ run: pipelineRuns, name: pipelines.name, notifications: pipelines.notifications })
    .from(pipelineRuns)
    .innerJoin(pipelines, eq(pipelines.id, pipelineRuns.pipelineId))
    .where(inArray(pipelineRuns.id, ids));
  return rows.map(({ run: r, name, notifications }) => {
    const spanContext = pipelineRunSpanContext(r.id);
    return {
      type: "pipeline_run",
      id: r.id,
      name,
      status: r.status,
      error: r.error as ExecutionErrorInfo | null,
      startedAt: r.startedAt,
      finishedAt: r.finishedAt,
      notifications: notifications as Notification[],
      spanContext,
      span: {
        name: "pipeline_run",
        parent: null,
        self: spanContext,
        start: r.createdAt,
        end: r.finishedAt ?? r.updatedAt,
        attributes: {
          "jobjockey.pipeline_run.id": r.id,
          "jobjockey.pipeline": name,
          "jobjockey.trigger": r.trigger,
          "jobjockey.status": r.status,
          "jobjockey.schedule_lag_ms": ms(r.scheduledAt, r.startedAt),
        },
        // A retry links to the run it retries.
        links: r.retryOf ? [pipelineRunSpanContext(r.retryOf)] : [],
        error: failed(r.status) ? (r.error as ExecutionErrorInfo | null) : null,
      },
    };
  });
}

const failed = (status: ExecutionStatus) => status === "FAILED" || status === "TIMED_OUT";

// Thresholds (seconds) of a subject's long_running notifications that are due and not sent yet.
const dueThresholds = (s: Subject, sent: number[], now: Date) => {
  if (!s.startedAt) return [];
  const elapsed = (now.getTime() - s.startedAt.getTime()) / 1000;
  const thresholds = s.notifications.flatMap((n) =>
    n.on.includes("long_running") && n.longRunningAfterSeconds !== undefined
      ? [n.longRunningAfterSeconds]
      : [],
  );
  return [...new Set(thresholds)].filter((t) => t <= elapsed && !sent.includes(t));
};

// Queues long_running notifications of running executions and pipeline runs whose threshold
// passed. Run by the reconciler, so they arrive up to its interval late.
export async function queueLongRunningNotifications(
  deps: NotificationDeps,
  { now = new Date(), limit = 100 }: { now?: Date; limit?: number } = {},
): Promise<SweepResult> {
  const { db } = deps;
  const hasLongRunning = (column: typeof jobs.notifications | typeof pipelines.notifications) =>
    sql`${column} @> '[{"on": ["long_running"]}]'::jsonb`;
  const executionRows = await db
    .select({ execution: executions, name: jobs.name, notifications: jobs.notifications })
    .from(executions)
    .innerJoin(jobs, eq(jobs.id, executions.jobId))
    .where(and(eq(executions.status, "RUNNING"), hasLongRunning(jobs.notifications)))
    .limit(limit);
  const runRows = await db
    .select({ run: pipelineRuns, name: pipelines.name, notifications: pipelines.notifications })
    .from(pipelineRuns)
    .innerJoin(pipelines, eq(pipelines.id, pipelineRuns.pipelineId))
    .where(and(eq(pipelineRuns.status, "RUNNING"), hasLongRunning(pipelines.notifications)))
    .limit(limit);

  const candidates = [
    ...executionRows.map(({ execution: e, name, notifications }) => ({
      table: executions,
      sent: e.longRunningNotified as number[],
      subject: {
        type: "execution" as const,
        id: e.id,
        name,
        status: e.status,
        error: null,
        startedAt: e.startedAt,
        finishedAt: null,
        node: e.nodeId,
        notifications: notifications as Notification[],
        spanContext: executionSpanContext(e),
      },
    })),
    ...runRows.map(({ run: r, name, notifications }) => ({
      table: pipelineRuns,
      sent: r.longRunningNotified as number[],
      subject: {
        type: "pipeline_run" as const,
        id: r.id,
        name,
        status: r.status,
        error: null,
        startedAt: r.startedAt,
        finishedAt: null,
        notifications: notifications as Notification[],
        spanContext: pipelineRunSpanContext(r.id),
      },
    })),
  ];

  const result: SweepResult = { claimed: 0, queued: 0 };
  for (const { table, sent, subject } of candidates) {
    const due = dueThresholds(subject, sent, now);
    if (due.length === 0) continue;
    const after = [...sent, ...due];
    // Claimed only if nobody else added thresholds since it was read.
    const [claimed] = await db
      .update(table)
      .set({ longRunningNotified: after })
      .where(
        and(
          eq(table.id, subject.id),
          sql`${table.longRunningNotified} = ${JSON.stringify(sent)}::jsonb`,
        ),
      )
      .returning({ id: table.id });
    if (!claimed) continue;
    const notifications = subject.notifications.filter(
      (n) => n.longRunningAfterSeconds !== undefined && due.includes(n.longRunningAfterSeconds),
    );
    try {
      const messages = await messagesFor(
        db,
        [{ ...subject, notifications }],
        () => ["long_running"],
        deps.consoleUrl,
        now,
      );
      if (messages.length > 0) await deps.queue.send(messages);
      result.claimed++;
      result.queued += messages.length;
    } catch (e) {
      await db
        .update(table)
        .set({ longRunningNotified: sent })
        .where(
          and(
            eq(table.id, subject.id),
            sql`${table.longRunningNotified} = ${JSON.stringify(after)}::jsonb`,
          ),
        );
      throw e;
    }
  }
  return result;
}

// Posts one queued message to its destination's webhook (the notifier Lambda). Throws when Slack
// does not accept it, so that SQS delivers it again (and finally to the dead-letter queue).
export async function deliverNotification(
  deps: { webhookUrl: (secretName: string) => Promise<string>; fetch: typeof fetch },
  message: NotificationMessage,
): Promise<void> {
  const url = await deps.webhookUrl(message.secretName);
  const res = await deps.fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(message.slack),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    const body = (await res.text()).slice(0, 200);
    throw new Error(`webhook of ${message.destination} answered ${res.status}: ${body}`);
  }
}
