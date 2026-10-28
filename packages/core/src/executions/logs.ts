// Logs of an execution (docs/design.md §2.6), read from CloudWatch Logs:
// - Lambda: the function's log group, narrowed to the attempts' RequestIds when all of them are
//   known, otherwise to the execution's time window.
// - ECS: the awslogs streams of the execution's tasks (<prefix>/<container>/<task id>).
// They are read forwards (from the start, or `since` a time) or backwards (the tail, then older
// pages), so that a long log never has to be read whole.
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/client.ts";
import { executions } from "../db/schema.ts";
import type { LogQuery, LogStore, ResourceInspector } from "../ports/index.ts";
import { ExecutionServiceError } from "./errors.ts";
import { type Attempt, ecsTaskGroup, isActive, type JobSnapshot } from "./model.ts";

export type LogPage = {
  events: { timestamp: number; message: string }[];
  // Pass back to continue. null when everything up to now has been read; while the execution is
  // running, call again later with `since` to follow it.
  nextToken: string | null;
  running: boolean;
  // Pass back as `olderToken` to read the events before these (tail and older reads). null when
  // there are none.
  olderToken: string | null;
};

export type LogRead = { nextToken?: string; since?: number; tail?: boolean; olderToken?: string };

type Window = Omit<LogQuery, "nextToken" | "limit">;

// Log events can be stamped slightly before the attempt was recorded as started (clock skew), and
// arrive after the execution finished.
const START_MARGIN_MS = 5_000;
const END_MARGIN_MS = 30_000;
const PAGE_LIMIT = 500;
// Filtering skips over non-matching events page by page; read a few pages per request.
const MAX_PAGES = 5;
// Backwards: the tail and each older page have up to this many events.
const TAIL_COUNT = 50;
const OLDER_COUNT = 200;
// CloudWatch Logs can only read forwards, so a backward read looks for a time range before the
// cursor that holds enough events and can be read in a few pages: starting with the last minute,
// widened while it holds too few and narrowed while it holds too many. When none is found (a burst
// of events), the narrowest range that held too many is read whole, keeping only its last events.
const INITIAL_SPAN_MS = 60_000;
const RANGE_PAGES = 2;
const MAX_ROUNDS = 8;
const BURST_PAGES = 20;

const tokenSchema = z.object({
  t: z.string(),
  startTime: z.number(),
  endTime: z.number().optional(),
  pattern: z.string().optional(),
  streams: z.array(z.string()).optional(),
});

const encodeToken = (window: Window, awsToken: string) =>
  Buffer.from(
    JSON.stringify({
      t: awsToken,
      startTime: window.startTime,
      endTime: window.endTime,
      pattern: window.pattern,
      streams: window.streams,
    }),
  ).toString("base64url");

// The token carries the query of the first page (CloudWatch Logs requires the same query for the
// following pages). It comes from the client, so it may only narrow the execution's own window.
function decodeToken(token: string, allowed: Window): Window & { nextToken: string } {
  let decoded: z.infer<typeof tokenSchema>;
  try {
    decoded = tokenSchema.parse(JSON.parse(Buffer.from(token, "base64url").toString("utf8")));
  } catch {
    throw new ExecutionServiceError("invalid", "invalid nextToken");
  }
  const withinTime =
    decoded.startTime >= allowed.startTime &&
    (allowed.endTime === undefined ||
      (decoded.endTime !== undefined && decoded.endTime <= allowed.endTime));
  const withinStreams =
    !allowed.streams || decoded.streams?.every((s) => allowed.streams?.includes(s)) === true;
  if (!withinTime || !withinStreams) {
    throw new ExecutionServiceError("invalid", "nextToken does not belong to this execution");
  }
  return {
    logGroup: allowed.logGroup,
    startTime: decoded.startTime,
    ...(decoded.endTime !== undefined ? { endTime: decoded.endTime } : {}),
    ...(decoded.pattern !== undefined ? { pattern: decoded.pattern } : {}),
    ...(decoded.streams !== undefined ? { streams: decoded.streams } : {}),
    nextToken: decoded.t,
  };
}

// Where a backward read continues: the events up to `end` (inclusive), less the last `skip` ones
// at `end` (already read; events can share a millisecond).
type Cursor = { end: number; skip: number };
type Event = LogPage["events"][number];

const cursorSchema = z.object({
  end: z.number().int(),
  skip: z.number().int().nonnegative(),
});

const encodeCursor = (cursor: Cursor) => Buffer.from(JSON.stringify(cursor)).toString("base64url");

// The window is not in the cursor but recomputed, so a cursor cannot reach outside of it.
function decodeCursor(token: string, window: Window): Cursor {
  try {
    const cursor = cursorSchema.parse(JSON.parse(Buffer.from(token, "base64url").toString("utf8")));
    const { endTime } = window;
    return endTime !== undefined && cursor.end > endTime ? { end: endTime, skip: 0 } : cursor;
  } catch {
    throw new ExecutionServiceError("invalid", "invalid olderToken");
  }
}

// The events of a time range (the last `keep` of them), if they fit in `pages` pages.
async function readRange(logs: LogStore, range: Window, pages = RANGE_PAGES, keep = Infinity) {
  let events: Event[] = [];
  let query: LogQuery = { ...range, limit: PAGE_LIMIT };
  for (let page = 0; page < pages; page++) {
    const result = await logs.filter(query);
    const read = result.events.map(({ timestamp, message }) => ({ timestamp, message }));
    events = [...events, ...read].slice(-keep);
    if (!result.nextToken) return events;
    query = { ...query, nextToken: result.nextToken };
  }
  return null;
}

// The events of a range up to the cursor, less the ones the cursor skips.
function beforeCursor(events: Event[], cursor: Cursor) {
  const atEnd = events.filter((e) => e.timestamp === cursor.end).length;
  return events.slice(0, events.length - Math.min(atEnd, cursor.skip));
}

// The span to try next: wider while every span tried was too narrow, otherwise between the widest
// that was too narrow (or much narrower) and the narrowest that was too wide. null when there is
// none left.
function nextSpan(fit: number, tooWide: number) {
  if (tooWide === Infinity) return fit * 4;
  const span = Math.floor(fit === 0 ? tooWide / 8 : (fit + tooWide) / 2);
  return span > fit && span < tooWide ? span : null;
}

// The widest range found that fits in a few pages: holding at least `count` events, reaching the
// start of the window, or the best one found within a few rounds. Its events, up to the cursor.
async function findRange(logs: LogStore, window: Window, cursor: Cursor, count: number) {
  let found: Range | null = null;
  let fit = 0;
  let tooWide = Infinity;
  for (let span: number | null = INITIAL_SPAN_MS, round = 0; span && round < MAX_ROUNDS; round++) {
    const startTime = Math.max(window.startTime, cursor.end - span);
    const events = await readRange(logs, { ...window, startTime, endTime: cursor.end });
    if (events) {
      found = { events: beforeCursor(events, cursor), startTime };
      if (found.events.length >= count || startTime === window.startTime) break;
      fit = span;
    } else {
      tooWide = span;
    }
    span = nextSpan(fit, tooWide);
  }
  const enough = found && (found.events.length >= count || found.startTime === window.startTime);
  if (!enough && tooWide !== Infinity) {
    found = (await readBurst(logs, window, cursor, count, tooWide)) ?? found;
  }
  if (!found) {
    throw new ExecutionServiceError(
      "unavailable",
      `too many log events just before ${new Date(cursor.end).toISOString()} to read backwards`,
    );
  }
  return found;
}

type Range = { events: Event[]; startTime: number };

// The last events of a range that holds too many to read whole in a few pages. One more than
// `count` tells that there are older ones.
async function readBurst(
  logs: LogStore,
  window: Window,
  cursor: Cursor,
  count: number,
  span: number,
): Promise<Range | null> {
  const startTime = Math.max(window.startTime, cursor.end - span);
  const range = { ...window, startTime, endTime: cursor.end };
  const events = await readRange(logs, range, BURST_PAGES, count + cursor.skip + 1);
  return events && { events: beforeCursor(events, cursor), startTime };
}

async function readBackward(logs: LogStore, window: Window, cursor: Cursor, count: number) {
  const { events, startTime } = await findRange(logs, window, cursor, count);
  const page = events.slice(-count);
  const first = page[0];
  let older: Cursor | null = null;
  if (first) {
    const atFirst = page.filter((e) => e.timestamp === first.timestamp).length;
    const skipped = first.timestamp === cursor.end ? cursor.skip : 0;
    older = { end: first.timestamp, skip: atFirst + skipped };
  } else if (startTime > window.startTime) {
    // Nothing in the range: continue before it.
    older = { end: startTime - 1, skip: 0 };
  }
  // A page shorter than asked for reached the start of the window.
  const more = events.length > count || startTime > window.startTime;
  return { events: page, olderToken: older && more ? encodeCursor(older) : null };
}

async function windowFor(
  inspector: ResourceInspector,
  row: typeof executions.$inferSelect,
  snapshot: JobSnapshot,
): Promise<Window | null> {
  const active = isActive(row.status);
  const attempts = row.attempts as Attempt[];
  const time = {
    startTime: (row.startedAt ?? row.createdAt).getTime() - START_MARGIN_MS,
    ...(row.finishedAt && !active ? { endTime: row.finishedAt.getTime() + END_MARGIN_MS } : {}),
  };

  if (snapshot.runner === "lambda") {
    const requestIds = attempts.map((a) => a.requestId);
    const known = !active && requestIds.length > 0 && requestIds.every((id) => id !== null);
    return {
      logGroup: snapshot.logGroup as string,
      ...time,
      ...(known ? { pattern: requestIds.map((id) => `?"${id}"`).join(" ") } : {}),
    };
  }

  const { target } = snapshot;
  const config = await inspector.getContainerLogConfig(
    target.taskDefinitionArn,
    target.containerName,
  );
  if (!config) {
    throw new ExecutionServiceError(
      "invalid",
      `container "${target.containerName}" of ${target.taskDefinitionArn} does not use the awslogs log driver`,
    );
  }
  const taskArns = new Set(attempts.flatMap((a) => (a.taskArn ? [a.taskArn] : [])));
  if (active) {
    const group = ecsTaskGroup(row.id);
    for (const arn of await inspector.listTasksInGroup(
      target.clusterArn,
      target.taskDefinitionArn,
      group,
    ))
      taskArns.add(arn);
  }
  if (taskArns.size === 0) return null;
  return {
    logGroup: snapshot.logGroup ?? config.logGroup,
    streams: [...taskArns].map(
      (arn) => `${config.streamPrefix}/${target.containerName}/${arn.split("/").pop()}`,
    ),
    ...time,
  };
}

async function readForward(logs: LogStore, window: Window, { nextToken, since }: LogRead) {
  let query: LogQuery = nextToken
    ? { ...decodeToken(nextToken, window), limit: PAGE_LIMIT }
    : { ...window, startTime: Math.max(window.startTime, since ?? 0), limit: PAGE_LIMIT };
  const events: LogPage["events"] = [];
  let token: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const result = await logs.filter(query);
    events.push(...result.events.map(({ timestamp, message }) => ({ timestamp, message })));
    token = result.nextToken;
    if (!token || events.length > 0) break;
    query = { ...query, nextToken: token };
  }
  return { events, nextToken: token ? encodeToken(query, token) : null, olderToken: null };
}

// The tail of the window (up to now while the execution runs), or the page before olderToken.
function readTailOrOlder(logs: LogStore, window: Window, olderToken: string | undefined) {
  if (olderToken === undefined) {
    const cursor = { end: window.endTime ?? Date.now(), skip: 0 };
    return readBackward(logs, window, cursor, TAIL_COUNT);
  }
  return readBackward(logs, window, decodeCursor(olderToken, window), OLDER_COUNT);
}

export async function getExecutionLogs(
  deps: { db: Db; logs: LogStore; inspector: ResourceInspector },
  executionId: string,
  read: LogRead = {},
): Promise<LogPage> {
  const backwards = read.tail === true || read.olderToken !== undefined;
  if (backwards && (read.nextToken !== undefined || read.since !== undefined)) {
    throw new ExecutionServiceError(
      "invalid",
      "tail and olderToken read backwards, without nextToken or since",
    );
  }
  const [row] = await deps.db.select().from(executions).where(eq(executions.id, executionId));
  if (!row) throw new ExecutionServiceError("not_found", `execution ${executionId} does not exist`);
  const running = isActive(row.status);
  const snapshot = row.jobSnapshot as JobSnapshot | null;
  // Not started yet, or skipped.
  const window = snapshot && (await windowFor(deps.inspector, row, snapshot));
  if (!window) return { events: [], nextToken: null, running, olderToken: null };
  const page = backwards
    ? { ...(await readTailOrOlder(deps.logs, window, read.olderToken)), nextToken: null }
    : await readForward(deps.logs, window, read);
  return { ...page, running };
}
