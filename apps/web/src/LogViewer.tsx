// The logs of an execution: the last events first, older pages on demand, and new events every few
// seconds while the execution runs (GET /executions/{id}/logs with `tail`, `olderToken` and
// `since`). At most MAX_EVENTS are kept; the oldest go beyond that.
import { type UIEvent, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useConsole } from "./components.tsx";
import type { LogEvent, LogPage, LogQuery } from "./data.ts";
import { formatLogTime } from "./format.ts";

type State = {
  events: LogEvent[];
  // The rest of a burst of new events that did not fit in one page.
  nextToken: string | undefined;
  olderToken: string | undefined;
  // Older events were dropped to keep at most MAX_EVENTS.
  capped: boolean;
  loaded: boolean;
  error: string | null;
};

export const FOLLOW_INTERVAL_MS = 3000;
export const MAX_EVENTS = 5000;
// Pages read in a row to catch up with a burst of new events.
const FOLLOW_PAGES = 20;

const key = (e: LogEvent) => `${e.timestamp}\n${e.message}`;
const backward = (query: LogQuery) => query.tail === true || query.olderToken !== undefined;

// Adds the page's events that are not shown yet (a `since` query repeats the last millisecond).
const merge = (state: State, query: LogQuery, page: LogPage): State => {
  const seen = new Set(state.events.map(key));
  const added = page.events.filter((e) => !seen.has(key(e)));
  const events = [...state.events, ...added].sort((a, b) => a.timestamp - b.timestamp);
  const capped = state.capped || events.length > MAX_EVENTS;
  const olderToken = backward(query) ? page.olderToken : state.olderToken;
  return {
    events: events.slice(-MAX_EVENTS),
    nextToken: backward(query) ? state.nextToken : page.nextToken,
    olderToken: capped ? undefined : olderToken,
    capped,
    loaded: true,
    error: null,
  };
};

const empty: State = {
  events: [],
  nextToken: undefined,
  olderToken: undefined,
  capped: false,
  loaded: false,
  error: null,
};

// Stays scrolled to the newest events while it is there.
function useStickToBottom(events: LogEvent[]) {
  const list = useRef<HTMLOListElement>(null);
  const atBottom = useRef(true);
  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll whenever the events change
  useLayoutEffect(() => {
    const el = list.current;
    if (el && atBottom.current) el.scrollTop = el.scrollHeight;
  }, [events]);
  const onScroll = (e: UIEvent<HTMLOListElement>) => {
    const el = e.currentTarget;
    atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 8;
  };
  return { ref: list, onScroll };
}

export function LogViewer({ executionId, running }: { executionId: string; running: boolean }) {
  const { api } = useConsole();
  const [state, setState] = useState<State>(empty);
  const latest = useRef(state);
  latest.current = state;
  const following = useRef(false);
  const scroll = useStickToBottom(state.events);

  const fetchPage = useCallback(
    async (query: LogQuery) => {
      try {
        const page = await api.getLogs(executionId, query);
        setState((s) => merge(s, query, page));
        return page;
      } catch (e) {
        setState((s) => ({
          ...s,
          loaded: true,
          error: e instanceof Error ? e.message : String(e),
        }));
        return null;
      }
    },
    [api, executionId],
  );

  // The tail first, then the events since the last one shown.
  const follow = useCallback(async () => {
    if (following.current) return;
    following.current = true;
    try {
      const { events, nextToken } = latest.current;
      const last = events[events.length - 1];
      let query: LogQuery = nextToken
        ? { nextToken }
        : last
          ? { since: last.timestamp }
          : { tail: true };
      for (let page = 0; page < FOLLOW_PAGES; page++) {
        const read = await fetchPage(query);
        if (!read?.nextToken) break;
        query = { nextToken: read.nextToken };
      }
    } finally {
      following.current = false;
    }
  }, [fetchPage]);

  useEffect(() => {
    latest.current = empty;
    setState(empty);
    void follow();
  }, [follow]);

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
      {(state.olderToken || state.capped) && (
        <div className="logs-header">
          {state.olderToken && (
            <button
              type="button"
              onClick={() => void fetchPage({ olderToken: state.olderToken as string })}
            >
              Load older
            </button>
          )}
          {state.capped && (
            <span className="muted">
              Showing the latest {MAX_EVENTS.toLocaleString("en-US")} events.
            </span>
          )}
        </div>
      )}
      {state.loaded && state.events.length === 0 && !state.error && (
        <p className="muted">No log events{running ? " yet" : ""}.</p>
      )}
      {!state.loaded && <p className="muted">Loading…</p>}
      {state.events.length > 0 && (
        <ol className="log-lines" aria-label="log events" {...scroll}>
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
      {running && (
        <div className="logs-footer">
          <span className="muted">Following new events…</span>
        </div>
      )}
    </div>
  );
}
