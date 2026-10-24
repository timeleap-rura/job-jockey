// The logs of an execution: the first page, older pages on demand, and new events every few
// seconds while the execution runs (GET /executions/{id}/logs with `since`).
import { useCallback, useEffect, useRef, useState } from "react";
import { useConsole } from "./components.tsx";
import type { LogPage } from "./data.ts";
import { formatLogTime } from "./format.ts";

type LogEvent = LogPage["events"][number];
type State = {
  events: LogEvent[];
  nextToken: string | null;
  loaded: boolean;
  error: string | null;
};

export const FOLLOW_INTERVAL_MS = 3000;

const key = (e: LogEvent) => `${e.timestamp}\n${e.message}`;

// Adds the page's events that are not shown yet (a `since` query repeats the last millisecond).
const merge = (state: State, page: LogPage): State => {
  const seen = new Set(state.events.map(key));
  const added = page.events.filter((e) => !seen.has(key(e)));
  return {
    events: [...state.events, ...added].sort((a, b) => a.timestamp - b.timestamp),
    nextToken: page.nextToken,
    loaded: true,
    error: null,
  };
};

const empty: State = { events: [], nextToken: null, loaded: false, error: null };

export function LogViewer({ executionId, running }: { executionId: string; running: boolean }) {
  const { api } = useConsole();
  const [state, setState] = useState<State>(empty);
  const latest = useRef(state);
  latest.current = state;

  const fetchPage = useCallback(
    async (query: { nextToken?: string; since?: number }) => {
      try {
        const page = await api.getLogs(executionId, query);
        setState((s) => merge(s, page));
      } catch (e) {
        setState((s) => ({
          ...s,
          loaded: true,
          error: e instanceof Error ? e.message : String(e),
        }));
      }
    },
    [api, executionId],
  );

  const follow = useCallback(() => {
    const { events, nextToken } = latest.current;
    // Older pages first; new events are read once caught up.
    if (nextToken) return;
    const last = events[events.length - 1];
    return fetchPage(last ? { since: last.timestamp } : {});
  }, [fetchPage]);

  useEffect(() => {
    setState(empty);
    void fetchPage({});
  }, [fetchPage]);

  const wasRunning = useRef(running);
  useEffect(() => {
    // Events can arrive after the execution finished; read once more when it does.
    if (wasRunning.current && !running) void follow();
    wasRunning.current = running;
    if (!running) return;
    const timer = setInterval(() => void follow(), FOLLOW_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [running, follow]);

  return (
    <div className="logs">
      {state.error && (
        <p role="alert" className="error">
          {state.error}
        </p>
      )}
      {state.loaded && state.events.length === 0 && !state.error && (
        <p className="muted">No log events{running ? " yet" : ""}.</p>
      )}
      {!state.loaded && <p className="muted">Loading…</p>}
      {state.events.length > 0 && (
        <ol className="log-lines" aria-label="log events">
          {state.events.map((e) => (
            <li key={key(e)}>
              <time dateTime={new Date(e.timestamp).toISOString()}>
                {formatLogTime(e.timestamp)}
              </time>
              <span>{e.message}</span>
            </li>
          ))}
        </ol>
      )}
      <div className="logs-footer">
        {state.nextToken && (
          <button
            type="button"
            onClick={() => void fetchPage({ nextToken: state.nextToken as string })}
          >
            Load more
          </button>
        )}
        {running && !state.nextToken && <span className="muted">Following new events…</span>}
      </div>
    </div>
  );
}
