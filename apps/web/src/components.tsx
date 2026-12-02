// Small building blocks shared by the screens.

import type { Timestamp } from "@bufbuild/protobuf/wkt";
import { type ExecutionStatus, type NodeStatus, Trigger } from "@job-jockey/proto";
import { Link } from "@tanstack/react-router";
import { createContext, type ReactNode, useContext, useEffect, useState } from "react";
import {
  type ConsoleApi,
  canExecute,
  type Execution,
  type Me,
  type PipelineRun,
  type Schedule,
} from "./data.ts";
import { formatDuration, formatJson, formatTime, statusLabel, statusTone } from "./format.ts";
import { ApiError } from "./query.ts";

// The API and the signed-in principal, for every screen. traceUrl links a trace to the tracing
// backend, when one is configured.
export type ConsoleContextValue = {
  api: ConsoleApi;
  me: Me;
  onLogout: () => void;
  traceUrl?: (traceId: string) => string | null;
};
export const ConsoleContext = createContext<ConsoleContextValue | null>(null);
export const useConsole = () => {
  const value = useContext(ConsoleContext);
  if (!value) throw new Error("useConsole outside of ConsoleContext");
  return value;
};
// A "Trace" row for KeyValues, linking to the trace of an execution or a pipeline run.
export const traceItems = (
  traceUrl: ConsoleContextValue["traceUrl"],
  traceId: string,
): [string, ReactNode][] => {
  const url = traceId ? traceUrl?.(traceId) : null;
  return url
    ? [
        [
          "Trace",
          <a key="trace" href={url} target="_blank" rel="noreferrer">
            <code>{traceId}</code>
          </a>,
        ],
      ]
    : [];
};

// Running and stopping need the execute permission (operator role / execute scope).
export const useCanExecute = () => canExecute(useConsole().me);

export const StatusBadge = ({ status }: { status: ExecutionStatus | NodeStatus }) => (
  <span className={`status status-${statusTone(status)}`}>{statusLabel(status)}</span>
);

// How many executions or runs of a job or pipeline are running and waiting to start, for its row
// in a list; nothing while there are none. `link` links each count to the history of that status.
export const ActiveCounts = ({
  running,
  pending,
  link,
}: {
  running: number;
  pending: number;
  link: (status: "RUNNING" | "PENDING", label: ReactNode) => ReactNode;
}) =>
  running === 0 && pending === 0 ? null : (
    <span className="active-counts">
      {running > 0 &&
        link(
          "RUNNING",
          <span className="status status-active">
            <span className="pulse" aria-hidden="true" />
            {running} running
          </span>,
        )}
      {pending > 0 &&
        link("PENDING", <span className="status status-muted">{pending} pending</span>)}
    </span>
  );

export const Loading = () => <p className="muted">Loading…</p>;

export const ErrorMessage = ({ error }: { error: Error }) => (
  <p role="alert" className="error">
    {error.message}
  </p>
);

// What the API answers (410) for an execution or pipeline run that the retention Lambda moved to
// the archive bucket (docs/design.md §2.8).
export const Archived = () => (
  <>
    <h1>Archived</h1>
    <p className="muted">
      This finished longer ago than the database keeps executions and pipeline runs, so it was moved
      to the archive bucket and is no longer shown here.
    </p>
  </>
);

// Loading and error states of a query, then its data.
export function QueryView<T>({
  query,
  children,
}: {
  query: { data: T | undefined; error: Error | null; isPending: boolean };
  children: (data: T) => ReactNode;
}) {
  if (query.error instanceof ApiError && query.error.status === 410) return <Archived />;
  if (query.error) return <ErrorMessage error={query.error} />;
  if (query.isPending || query.data === undefined) return <Loading />;
  return <>{children(query.data)}</>;
}

export const Section = ({
  title,
  actions,
  children,
}: {
  title: string;
  actions?: ReactNode;
  children: ReactNode;
}) => (
  <section className="section">
    <div className="section-header">
      <h2>{title}</h2>
      {actions}
    </div>
    {children}
  </section>
);

export const KeyValues = ({ items }: { items: [string, ReactNode][] }) => (
  <dl className="key-values">
    {items.map(([key, value]) => (
      <div key={key}>
        <dt>{key}</dt>
        <dd>{value}</dd>
      </div>
    ))}
  </dl>
);

export const Json = ({ value, label }: { value: unknown; label: string }) => (
  <figure className="json" aria-label={label}>
    <pre>{formatJson(value)}</pre>
  </figure>
);

// A definition as its file under config/, hidden until asked for, with a button to copy it.
export function ConfigFile({ path, content }: { path: string; content: string }) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState<"copied" | "failed" | null>(null);
  const copy = () =>
    navigator.clipboard.writeText(content).then(
      () => setCopied("copied"),
      () => setCopied("failed"),
    );
  return (
    <div className="config-file">
      <div className="config-file-actions">
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? "Hide config file" : "Show config file"}
        </button>
        {open && (
          <>
            <button type="button" onClick={copy}>
              Copy
            </button>
            {copied && (
              <span className="muted" role="status">
                {copied === "copied" ? "Copied." : "Could not copy."}
              </span>
            )}
          </>
        )}
      </div>
      {open && (
        <figure className="json" aria-label={path}>
          <figcaption className="muted">
            <code>{path}</code>, as applied (variables replaced, defaults filled in)
          </figcaption>
          <pre>
            <code>{content}</code>
          </pre>
        </figure>
      )}
    </div>
  );
}

export const ErrorInfo = ({ error }: { error: { error: string; cause?: string } | undefined }) =>
  error ? (
    <div className="error-box" role="note" aria-label="error">
      <strong>{error.error}</strong>
      {error.cause && <pre>{error.cause}</pre>}
    </div>
  ) : null;

export const Empty = ({ children }: { children: ReactNode }) => <p className="muted">{children}</p>;

// A list's schedule cell: each expression, struck through when its schedule is disabled.
export const ScheduleExpressions = ({ schedules }: { schedules: Schedule[] }) =>
  schedules.length === 0
    ? "—"
    : schedules.map((s) =>
        s.enabled ? (
          <code key={s.name}>{s.expression}</code>
        ) : (
          <del key={s.name} title="disabled">
            <code>{s.expression}</code>
          </del>
        ),
      );

// `activation` renders the cell that turns a schedule on for a while; the column is there when a
// schedule allows that.
export const SchedulesTable = ({
  schedules,
  activation,
}: {
  schedules: Schedule[];
  activation: (schedule: Schedule) => ReactNode;
}) => {
  const activatable = schedules.some((s) => s.activationMaxMinutes !== undefined || s.activeUntil);
  return schedules.length === 0 ? (
    <Empty>No schedules. Runs start only manually.</Empty>
  ) : (
    <table>
      <thead>
        <tr>
          <th>Name</th>
          <th>Description</th>
          <th>Expression</th>
          <th>Time zone</th>
          <th>Enabled</th>
          {activatable && <th>Activation</th>}
          <th>Input</th>
        </tr>
      </thead>
      <tbody>
        {schedules.map((s) => (
          <tr key={s.name}>
            <td>{s.name}</td>
            <td>{s.description ?? ""}</td>
            <td>
              <code>{s.expression}</code>
            </td>
            <td>{s.timezone}</td>
            <td>{s.enabled ? "yes" : "no"}</td>
            {activatable && <td>{activation(s)}</td>}
            <td>
              <code>{JSON.stringify(s.input ?? {})}</code>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
};

export const ExecutionsTable = ({
  items,
  showJob = true,
}: {
  items: Execution[];
  showJob?: boolean;
}) =>
  items.length === 0 ? (
    <Empty>No executions.</Empty>
  ) : (
    <table>
      <thead>
        <tr>
          <th>Execution</th>
          {showJob && <th>Job</th>}
          <th>Status</th>
          <th>Trigger</th>
          <th>Started</th>
          <th>Duration</th>
        </tr>
      </thead>
      <tbody>
        {items.map((e) => (
          <tr key={e.id}>
            <td>
              <Link to="/executions/$id" params={{ id: e.id }}>
                <ShortId id={e.id} />
              </Link>
            </td>
            {showJob && (
              <td>
                <Link to="/jobs/$name" params={{ name: e.job }}>
                  {e.job}
                </Link>
              </td>
            )}
            <td>
              <StatusBadge status={e.status} />
            </td>
            <td>{triggerLabel(e)}</td>
            <td>{formatTime(e.startedAt ?? e.createdAt)}</td>
            <td>
              <Duration startedAt={e.startedAt} finishedAt={e.finishedAt} />
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );

// How often the duration of something still running is redrawn.
export const DURATION_TICK_MS = 1000;

// The time since startedAt, counting up while finishedAt is unset (until the record read again
// carries it), and the recorded duration after.
export function Duration({
  startedAt,
  finishedAt,
}: {
  startedAt: Timestamp | undefined;
  finishedAt: Timestamp | undefined;
}) {
  const now = useNow(startedAt !== undefined && finishedAt === undefined);
  return <>{formatDuration(startedAt, finishedAt, now)}</>;
}

// The current time, redrawn every DURATION_TICK_MS while `ticking`.
export function useNow(ticking: boolean) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), DURATION_TICK_MS);
    return () => clearInterval(timer);
  }, [ticking]);
  return now;
}

// The last 8 hex digits: UUIDv7 ids start with their creation time, so ids made within about a
// minute share their first 8, while the end is random (in v4 ids too). The full id on hover.
export const ShortId = ({ id }: { id: string }) => <code title={id}>{id.slice(-8)}</code>;

export const triggerLabel = (e: {
  trigger: Trigger;
  triggeredBy: string;
  schedule?: string;
  nodeId?: string;
}) => {
  if (e.trigger === Trigger.SCHEDULED) return `schedule ${e.schedule ?? ""}`.trim();
  if (e.trigger === Trigger.PIPELINE) return `pipeline node ${e.nodeId ?? ""}`.trim();
  return `manual (${e.triggeredBy})`;
};

export const PipelineRunsTable = ({
  items,
  showPipeline = true,
}: {
  items: PipelineRun[];
  showPipeline?: boolean;
}) =>
  items.length === 0 ? (
    <Empty>No runs.</Empty>
  ) : (
    <table>
      <thead>
        <tr>
          <th>Run</th>
          {showPipeline && <th>Pipeline</th>}
          <th>Status</th>
          <th>Trigger</th>
          <th>Started</th>
          <th>Duration</th>
        </tr>
      </thead>
      <tbody>
        {items.map((r) => (
          <tr key={r.id}>
            <td>
              <Link to="/pipeline-runs/$id" params={{ id: r.id }}>
                <ShortId id={r.id} />
              </Link>
            </td>
            {showPipeline && (
              <td>
                <Link to="/pipelines/$name" params={{ name: r.pipeline }}>
                  {r.pipeline}
                </Link>
              </td>
            )}
            <td>
              <StatusBadge status={r.status} />
            </td>
            <td>{triggerLabel(r)}</td>
            <td>{formatTime(r.startedAt ?? r.createdAt)}</td>
            <td>
              <Duration startedAt={r.startedAt} finishedAt={r.finishedAt} />
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );

// Lists are not polled (each poll is a database read); they are fetched again on this button, on
// window focus and on navigation.
export const RefreshButton = ({
  query,
}: {
  query: { refetch: () => unknown; isFetching: boolean };
}) => (
  <button type="button" disabled={query.isFetching} onClick={() => void query.refetch()}>
    Refresh
  </button>
);

// Older/newer pages through a cursor kept in the URL.
export const Pager = ({
  nextCursor,
  cursor,
  onPage,
}: {
  nextCursor: string | undefined;
  cursor: string | undefined;
  onPage: (cursor: string | undefined) => void;
}) =>
  nextCursor || cursor ? (
    <div className="pager">
      {cursor && (
        <button type="button" onClick={() => onPage(undefined)}>
          Newest
        </button>
      )}
      {nextCursor && (
        <button type="button" onClick={() => onPage(nextCursor)}>
          Older
        </button>
      )}
    </div>
  ) : null;
