// Executions: the history (filtered by job and status, paged), and one execution with its
// attempts, input / output, logs and a stop button while it runs.

import { ExecutionStatus } from "@job-jockey/proto";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams, useSearch } from "@tanstack/react-router";
import type { ReactNode } from "react";
import {
  Duration,
  ErrorInfo,
  ExecutionsTable,
  Json,
  KeyValues,
  Pager,
  QueryView,
  RefreshButton,
  Section,
  ShortId,
  StatusBadge,
  traceItems,
  triggerLabel,
  useCanExecute,
  useConsole,
} from "../components.tsx";
import { formatTime, isActive, STATUSES, type StatusLabel, valueJson } from "../format.ts";
import { LogViewer } from "../LogViewer.tsx";

// How often a running execution or pipeline run is read again.
export const ACTIVE_REFRESH_MS = 3000;
// The lists of jobs and pipelines are read again while any of them is running or pending, to show
// when those finish.
export const listRefresh = (items: { runningCount: number; pendingCount: number }[] | undefined) =>
  items?.some((i) => i.runningCount > 0 || i.pendingCount > 0) ? ACTIVE_REFRESH_MS : false;

// The histories are read again while any execution or run on the page is running or pending, so
// a finished one shows its status and recorded duration (until then, its duration counts up).
export const historyRefresh = (page: { items: { status: ExecutionStatus }[] } | undefined) =>
  page?.items.some((i) => isActive(i.status)) ? ACTIVE_REFRESH_MS : false;

export type ListSearch = { status?: StatusLabel; cursor?: string };

const parseListSearch = (search: Record<string, unknown>): ListSearch => ({
  ...(typeof search.status === "string" && (STATUSES as readonly string[]).includes(search.status)
    ? { status: search.status as StatusLabel }
    : {}),
  ...(typeof search.cursor === "string" && search.cursor ? { cursor: search.cursor } : {}),
});

const nonEmpty = (value: unknown) => (typeof value === "string" && value ? value : undefined);

// The filters of the history pages, from the address. The router keeps unknown and invalid params
// next to the validated ones, so the pages read their filters through these too.
export const executionSearch = (search: Record<string, unknown>) => {
  const job = nonEmpty(search.job);
  return { ...parseListSearch(search), ...(job ? { job } : {}) };
};
export const pipelineRunSearch = (search: Record<string, unknown>) => {
  const pipeline = nonEmpty(search.pipeline);
  return { ...parseListSearch(search), ...(pipeline ? { pipeline } : {}) };
};

export function StatusFilter({
  value,
  onChange,
}: {
  value: StatusLabel | undefined;
  onChange: (status: StatusLabel | undefined) => void;
}) {
  return (
    <label>
      Status
      <select
        value={value ?? ""}
        onChange={(e) => onChange((e.target.value || undefined) as StatusLabel | undefined)}
      >
        <option value="">any</option>
        {STATUSES.map((s) => (
          <option key={s} value={s}>
            {s}
          </option>
        ))}
      </select>
    </label>
  );
}

export function ExecutionsPage() {
  const { api } = useConsole();
  const search = executionSearch(useSearch({ from: "/executions" }));
  const navigate = useNavigate({ from: "/executions" });
  const jobs = useQuery({ queryKey: ["jobs"], queryFn: () => api.listJobs() });
  const executions = useQuery({
    queryKey: ["executions", search],
    queryFn: () => api.listExecutions(search),
    refetchInterval: (q) => historyRefresh(q.state.data),
  });
  // A new filter starts from the newest page.
  const filter = (next: Partial<typeof search>) =>
    void navigate({ search: { ...search, ...next, cursor: undefined } });

  return (
    <>
      <h1>Executions</h1>
      <div className="filters">
        <label>
          Job
          <select
            value={search.job ?? ""}
            onChange={(e) => filter({ job: e.target.value || undefined })}
          >
            <option value="">any</option>
            {(jobs.data ?? []).map((j) => (
              <option key={j.name} value={j.name}>
                {j.name}
              </option>
            ))}
          </select>
        </label>
        <StatusFilter value={search.status} onChange={(status) => filter({ status })} />
        <RefreshButton query={executions} />
      </div>
      <QueryView query={executions}>
        {(page) => (
          <>
            <ExecutionsTable items={page.items} />
            <Pager
              cursor={search.cursor}
              nextCursor={page.nextCursor}
              onPage={(cursor) => void navigate({ search: { ...search, cursor } })}
            />
          </>
        )}
      </QueryView>
    </>
  );
}

export function ExecutionPage() {
  const { id } = useParams({ from: "/executions/$id" });
  const { api, traceUrl } = useConsole();
  const canExecute = useCanExecute();
  const queryClient = useQueryClient();
  const execution = useQuery({
    queryKey: ["execution", id],
    queryFn: () => api.getExecution(id),
    refetchInterval: (q) =>
      q.state.data && isActive(q.state.data.status) ? ACTIVE_REFRESH_MS : false,
  });
  const stop = useMutation({
    mutationFn: () => api.stopExecution(id),
    onSuccess: (stopped) => queryClient.setQueryData(["execution", id], stopped),
  });

  return (
    <>
      <p className="breadcrumbs">
        <Link to="/executions">Executions</Link> /
      </p>
      <QueryView query={execution}>
        {(e) => (
          <>
            <div className="title-row">
              <h1>
                <Link to="/jobs/$name" params={{ name: e.job }}>
                  {e.job}
                </Link>{" "}
                <StatusBadge status={e.status} />
              </h1>
              {canExecute && isActive(e.status) && (
                <button
                  type="button"
                  className="danger"
                  disabled={stop.isPending}
                  onClick={() => {
                    if (window.confirm(`Stop this execution of ${e.job}?`)) stop.mutate();
                  }}
                >
                  Stop
                </button>
              )}
            </div>
            {stop.error && (
              <p role="alert" className="error">
                {stop.error.message}
              </p>
            )}
            <ErrorInfo error={e.error} />
            <Section title="Summary">
              <KeyValues
                items={[
                  ["Execution", <code key="id">{e.id}</code>],
                  ...traceItems(traceUrl, e.traceId),
                  ["Trigger", triggerLabel(e)],
                  ...(e.pipelineRunId
                    ? ([
                        [
                          "Pipeline run",
                          <Link key="run" to="/pipeline-runs/$id" params={{ id: e.pipelineRunId }}>
                            <ShortId id={e.pipelineRunId} /> (node {e.nodeId})
                          </Link>,
                        ],
                      ] as [string, ReactNode][])
                    : []),
                  ["Scheduled at", formatTime(e.scheduledAt)],
                  ...(e.queuedAt
                    ? ([
                        [
                          e.status === ExecutionStatus.PENDING
                            ? "Waiting for a slot since"
                            : "Queued at",
                          formatTime(e.queuedAt),
                        ],
                      ] as [string, ReactNode][])
                    : []),
                  ["Started", formatTime(e.startedAt)],
                  ["Finished", formatTime(e.finishedAt)],
                  [
                    "Duration",
                    <Duration key="duration" startedAt={e.startedAt} finishedAt={e.finishedAt} />,
                  ],
                  ["Timeout", e.timeoutSeconds ? `${e.timeoutSeconds}s per attempt` : "—"],
                ]}
              />
            </Section>
            <Section title="Attempts">
              {e.attempts.length === 0 ? (
                <p className="muted">No attempt has finished yet.</p>
              ) : (
                <table>
                  <thead>
                    <tr>
                      <th>#</th>
                      <th>Status</th>
                      <th>Started</th>
                      <th>Duration</th>
                      <th>Error</th>
                    </tr>
                  </thead>
                  <tbody>
                    {e.attempts.map((a) => (
                      <tr key={a.attempt}>
                        <td>{a.attempt}</td>
                        <td>
                          <StatusBadge status={a.status} />
                        </td>
                        <td>{formatTime(a.startedAt)}</td>
                        <td>
                          <Duration startedAt={a.startedAt} finishedAt={a.finishedAt} />
                        </td>
                        <td>{a.error ? a.error.error : ""}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </Section>
            <div className="columns">
              <Section title="Input">
                <Json value={e.input ?? null} label="input" />
                {e.override && (
                  <>
                    <h3>Overridden for this run</h3>
                    <Json value={e.override} label="override" />
                  </>
                )}
              </Section>
              <Section title="Output">
                <Json value={valueJson(e.output)} label="output" />
              </Section>
            </div>
            <Section title="Logs">
              <LogViewer executionId={e.id} running={isActive(e.status)} />
            </Section>
          </>
        )}
      </QueryView>
    </>
  );
}
