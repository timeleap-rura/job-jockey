// Pipeline runs: the history, and one run drawn as its graph with the status of each node.
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams, useSearch } from "@tanstack/react-router";
import {
  ErrorInfo,
  Json,
  KeyValues,
  Pager,
  PipelineRunsTable,
  QueryView,
  Section,
  StatusBadge,
  triggerLabel,
  useCanExecute,
  useConsole,
} from "../components.tsx";
import { formatDuration, formatTime, isActive } from "../format.ts";
import { PipelineGraph } from "../PipelineGraph.tsx";
import { ACTIVE_REFRESH_MS, pipelineRunSearch, StatusFilter } from "./executions.tsx";
import { LIST_REFRESH_MS } from "./jobs.tsx";

export function PipelineRunsPage() {
  const { api } = useConsole();
  const search = pipelineRunSearch(useSearch({ from: "/pipeline-runs" }));
  const navigate = useNavigate({ from: "/pipeline-runs" });
  const pipelines = useQuery({ queryKey: ["pipelines"], queryFn: () => api.listPipelines() });
  const runs = useQuery({
    queryKey: ["pipeline-runs", search],
    queryFn: () => api.listPipelineRuns(search),
    refetchInterval: LIST_REFRESH_MS,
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

export function PipelineRunPage() {
  const { id } = useParams({ from: "/pipeline-runs/$id" });
  const { api } = useConsole();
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

  return (
    <>
      <p className="breadcrumbs">
        <Link to="/pipeline-runs">Pipeline runs</Link> /
      </p>
      <QueryView query={run}>
        {(r) => (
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
            </div>
            {stop.error && (
              <p role="alert" className="error">
                {stop.error.message}
              </p>
            )}
            <ErrorInfo error={r.error} />
            <Section title="Nodes">
              <PipelineGraph nodes={r.nodes} />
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
                  {r.nodes.map((n) => (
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
                      <td>{formatDuration(n.startedAt, n.finishedAt)}</td>
                      <td>
                        {n.executionId ? (
                          <Link to="/executions/$id" params={{ id: n.executionId }}>
                            <code>{n.executionId.slice(0, 8)}</code>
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
                  ["Trigger", triggerLabel(r)],
                  ["Scheduled at", formatTime(r.scheduledAt)],
                  ["Started", formatTime(r.startedAt)],
                  ["Finished", formatTime(r.finishedAt)],
                  ["Duration", formatDuration(r.startedAt, r.finishedAt)],
                  ["Timeout", `${r.timeoutSeconds}s`],
                ]}
              />
              <h3>Input (for every node)</h3>
              <Json value={r.input} label="input" />
            </Section>
          </>
        )}
      </QueryView>
    </>
  );
}
