import {
  CloudWatchLogsClient,
  FilterLogEventsCommand,
  ResourceNotFoundException,
} from "@aws-sdk/client-cloudwatch-logs";
import type { LogQuery, LogStore } from "../../ports/index.ts";

export class AwsLogStore implements LogStore {
  private readonly logs: CloudWatchLogsClient;

  constructor(logs = new CloudWatchLogsClient({})) {
    this.logs = logs;
  }

  async filter(query: LogQuery) {
    try {
      const out = await this.logs.send(
        new FilterLogEventsCommand({
          logGroupName: query.logGroup,
          logStreamNames: query.streams,
          filterPattern: query.pattern,
          startTime: query.startTime,
          endTime: query.endTime,
          nextToken: query.nextToken,
          limit: query.limit,
        }),
      );
      const events = (out.events ?? [])
        .map((e) => ({
          timestamp: e.timestamp ?? 0,
          message: e.message ?? "",
          stream: e.logStreamName ?? "",
        }))
        .sort((a, b) => a.timestamp - b.timestamp);
      return { events, nextToken: out.nextToken ?? null };
    } catch (e) {
      // The log group is created on the first log line.
      if (e instanceof ResourceNotFoundException) return { events: [], nextToken: null };
      throw e;
    }
  }
}
