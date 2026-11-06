// Pipeline runs: the history, and one run drawn as its graph with the status of each node.

import { ExecutionStatus } from "@job-jockey/proto";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { useMemo } from "react";
import {
  Duration,
  ErrorInfo,
  Json,
  KeyValues,
  Pager,
  PipelineRunsTable,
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
import { runNodes } from "../data.ts";
import { formatTime, isActive } from "../format.ts";
import { PipelineGraph } from "../PipelineGraph.tsx";
import {
  ACTIVE_REFRESH_MS,
  historyRefresh,
  pipelineRunSearch,
  StatusFilter,
} from "./executions.tsx";

export function PipelineRunsPage() {
  const { api } = useConsole();
  const search = pipelineRunSearch(useSearch({ from: "/pipeline-runs" }));
  const navigate = useNavigate({ from: "/pipeline-runs" });
  const pipelines = useQuery({ queryKey: ["pipelines"], queryFn: () => api.listPipelines() });
  const runs = useQuery({
    queryKey: ["pipeline-runs", search],
    queryFn: () => api.listPipelineRuns(search),
    refetchInterval: (q) => historyRefresh(q.state.data),
  });
  const filter = (next: Partial<typeof search>) =>
    void navigate({ search: { ...search, ...next, cursor: undefined } });

  return (
    <>
      <h1>Pipeline runs</h1>
      <div className="filters">
        <label>
          Pipeline
          <select
            value={search.pipeline ?? ""}
            onChange={(e) => filter({ pipeline: e.target.value || undefined })}
          >
            <option value="">any</option>
            {(pipelines.data ?? []).map((p) => (
              <option key={p.name} value={p.name}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
        <StatusFilter value={search.status} onChange={(status) => filter({ status })} />
        <RefreshButton query={runs} />
      </div>
      <QueryView query={runs}>
        {(page) => (
          <>
            <PipelineRunsTable items={page.items} />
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

// Runs that failed, timed out or were stopped can be retried from their failed nodes.
const RETRYABLE = [ExecutionStatus.FAILED, ExecutionStatus.TIMED_OUT, ExecutionStatus.ABORTED];

export function PipelineRunPage() {
  const { id } = useParams({ from: "/pipeline-runs/$id" });
  const { api, traceUrl } = useConsole();
  const canExecute = useCanExecute();
  const queryClient = useQueryClient();
  const run = useQuery({
    queryKey: ["pipeline-run", id],
    queryFn: () => api.getPipelineRun(id),
    refetchInterval: (q) =>
      q.state.data && isActive(q.state.data.status) ? ACTIVE_REFRESH_MS : false,
  });
  const stop = useMutation({
    mutationFn: () => api.stopPipelineRun(id),
    onSuccess: (stopped) => queryClient.setQueryData(["pipeline-run", id], stopped),
  });
  const navigate = useNavigate();
  // One Idempotency-Key per run shown, so a double click starts one retry.
  // oxlint-disable-next-line react-hooks/exhaustive-deps -- a new key for each run
  const retryKey = useMemo(() => crypto.randomUUID(), [id]);
  const retry = useMutation({
    mutationFn: () => api.retryPipelineRun(id, retryKey),
    onSuccess: (started) => {
      void queryClient.invalidateQueries({ queryKey: ["pipeline-runs"] });
      void navigate({ to: "/pipeline-runs/$id", params: { id: started.id } });
    },
  });

  return (
    <>
      <p className="breadcrumbs">
        <Link to="/pipeline-runs">Pipeline runs</Link> /
      </p>
      <QueryView query={run}>
        {(r) => {
          const nodes = runNodes(r);
          return (
            <>
              <div className="title-row">
                <h1>
                  <Link to="/pipelines/$name" params={{ name: r.pipeline }}>
                    {r.pipeline}
                  </Link>{" "}
                  <StatusBadge status={r.status} />
                </h1>
                {canExecute && isActive(r.status) && (
                  <button
                    type="button"
                    className="danger"
                    disabled={stop.isPending}
                    onClick={() => {
                      if (
                        window.confirm(`Stop this run of ${r.pipeline}? Running nodes are stopped.`)
                      )
                        stop.mutate();
                    }}
                  >
                    Stop
                  </button>
                )}
                {canExecute && RETRYABLE.includes(r.status) && (
                  <button
                    type="button"
                    disabled={retry.isPending}
                    onClick={() => retry.mutate()}
                    title="A new run of the nodes that did not succeed"
                  >
                    Retry failed nodes
                  </button>
                )}
              </div>
              {[stop.error, retry.error].map(
                (error) =>
                  error && (
                    <p key={error.message} role="alert" className="error">
                      {error.message}
                    </p>
                  ),
              )}
              {r.retryOf && (
                <p>
                  Retries{" "}
                  <Link to="/pipeline-runs/$id" params={{ id: r.retryOf }}>
                    <ShortId id={r.retryOf} />
                  </Link>
                  ; nodes that succeeded there were not run again.
                </p>
              )}
              <ErrorInfo error={r.error} />
              <Section title="Nodes">
                <PipelineGraph nodes={nodes} />
                <table>
                  <thead>
                    <tr>
                      <th>Node</th>
                      <th>Job</th>
                      <th>Status</th>
                      <th>Started</th>
                      <th>Duration</th>
                      <th>Execution</th>
                    </tr>
                  </thead>
                  <tbody>
                    {nodes.map((n) => (
                      <tr key={n.id}>
                        <td>{n.id}</td>
                        <td>
                          <Link to="/jobs/$name" params={{ name: n.job }}>
                            {n.job}
                          </Link>
                        </td>
                        <td>
                          <StatusBadge status={n.status} />
                        </td>
                        <td>{formatTime(n.startedAt)}</td>
                        <td>
                          <Duration startedAt={n.startedAt} finishedAt={n.finishedAt} />
                        </td>
                        <td>
                          {n.executionId ? (
                            <Link to="/executions/$id" params={{ id: n.executionId }}>
                              <ShortId id={n.executionId} />
                            </Link>
                          ) : (
                            "—"
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </Section>
              <Section title="Summary">
                <KeyValues
                  items={[
                    ["Run", <code key="id">{r.id}</code>],
                    ...traceItems(traceUrl, r.traceId),
                    ["Trigger", triggerLabel(r)],
                    ["Scheduled at", formatTime(r.scheduledAt)],
                    ["Started", formatTime(r.startedAt)],
                    ["Finished", formatTime(r.finishedAt)],
                    [
                      "Duration",
                      <Duration key="duration" startedAt={r.startedAt} finishedAt={r.finishedAt} />,
                    ],
                    ["Timeout", `${r.timeoutSeconds}s`],
                  ]}
                />
                <h3>Input (for every node)</h3>
                <Json value={r.input ?? {}} label="input" />
              </Section>
            </>
          );
        }}
      </QueryView>
    </>
  );
}
