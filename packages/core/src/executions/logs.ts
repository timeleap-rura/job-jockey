// Logs of an execution (docs/design.md §2.6), read from CloudWatch Logs:
// - Lambda: the function's log group, narrowed to the attempts' RequestIds when all of them are
//   known, otherwise to the execution's time window.
// - ECS: the awslogs streams of the execution's tasks (<prefix>/<container>/<task id>).
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/client.ts";
import { executions } from "../db/schema.ts";
import type { LogQuery, LogStore, ResourceInspector } from "../ports/index.ts";
import { ExecutionServiceError } from "./errors.ts";
import { type Attempt, isActive, type JobSnapshot } from "./model.ts";

export type LogPage = {
  events: { timestamp: number; message: string }[];
  // Pass back to continue. null when everything up to now has been read; while the execution is
  // running, call again later with `since` to follow it.
  nextToken: string | null;
  running: boolean;
};

type Window = Omit<LogQuery, "nextToken" | "limit">;

// Log events can be stamped slightly before the attempt was recorded as started (clock skew), and
// arrive after the execution finished.
const START_MARGIN_MS = 5_000;
const END_MARGIN_MS = 30_000;
const PAGE_LIMIT = 500;
// Filtering skips over non-matching events page by page; read a few pages per request.
const MAX_PAGES = 5;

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
    for (const arn of await inspector.listTasksStartedBy(target.clusterArn, row.id))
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

export async function getExecutionLogs(
  deps: { db: Db; logs: LogStore; inspector: ResourceInspector },
  executionId: string,
  { nextToken, since }: { nextToken?: string; since?: number } = {},
): Promise<LogPage> {
  const [row] = await deps.db.select().from(executions).where(eq(executions.id, executionId));
  if (!row) throw new ExecutionServiceError("not_found", `execution ${executionId} does not exist`);
  const running = isActive(row.status);
  const snapshot = row.jobSnapshot as JobSnapshot | null;
  // Not started yet, or skipped.
  const window = snapshot && (await windowFor(deps.inspector, row, snapshot));
  if (!window) return { events: [], nextToken: null, running };

  let query: LogQuery = nextToken
    ? { ...decodeToken(nextToken, window), limit: PAGE_LIMIT }
    : { ...window, startTime: Math.max(window.startTime, since ?? 0), limit: PAGE_LIMIT };
  const events: LogPage["events"] = [];
  let token: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const result = await deps.logs.filter(query);
    events.push(...result.events.map(({ timestamp, message }) => ({ timestamp, message })));
    token = result.nextToken;
    if (!token || events.length > 0) break;
    query = { ...query, nextToken: token };
  }
  return { events, nextToken: token ? encodeToken(query, token) : null, running };
}
