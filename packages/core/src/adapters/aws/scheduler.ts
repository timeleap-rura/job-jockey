import {
  CreateScheduleCommand,
  DeleteScheduleCommand,
  GetScheduleCommand,
  type GetScheduleCommandOutput,
  paginateListSchedules,
  ResourceNotFoundException,
  SchedulerClient,
  UpdateScheduleCommand,
} from "@aws-sdk/client-scheduler";
import type { ScheduleRegistry, ScheduleSpec } from "../../ports/index.ts";

// AWS defaults when a schedule has no retry policy.
const DEFAULT_MAX_RETRY_ATTEMPTS = 185;
const DEFAULT_MAX_EVENT_AGE_SECONDS = 86400;

export class AwsScheduleRegistry implements ScheduleRegistry {
  private readonly group: string;
  private readonly client: SchedulerClient;

  constructor(group: string, client = new SchedulerClient({})) {
    this.group = group;
    this.client = client;
  }

  async list(): Promise<ScheduleSpec[]> {
    const names: string[] = [];
    for await (const page of paginateListSchedules(
      { client: this.client },
      { GroupName: this.group },
    )) {
      for (const s of page.Schedules ?? []) if (s.Name) names.push(s.Name);
    }
    const specs: ScheduleSpec[] = [];
    for (const name of names) {
      try {
        specs.push(
          toSpec(
            await this.client.send(new GetScheduleCommand({ GroupName: this.group, Name: name })),
          ),
        );
      } catch (e) {
        // Deleted between list and get.
        if (!(e instanceof ResourceNotFoundException)) throw e;
      }
    }
    return specs;
  }

  async create(spec: ScheduleSpec) {
    await this.client.send(new CreateScheduleCommand(this.toInput(spec)));
  }

  async update(spec: ScheduleSpec) {
    await this.client.send(new UpdateScheduleCommand(this.toInput(spec)));
  }

  async delete(name: string) {
    try {
      await this.client.send(new DeleteScheduleCommand({ GroupName: this.group, Name: name }));
    } catch (e) {
      if (!(e instanceof ResourceNotFoundException)) throw e;
    }
  }

  private toInput(spec: ScheduleSpec) {
    return {
      GroupName: this.group,
      Name: spec.name,
      Description: spec.description ?? undefined,
      ScheduleExpression: spec.expression,
      ScheduleExpressionTimezone: spec.timezone,
      State: spec.state,
      StartDate: spec.startAt ? new Date(spec.startAt) : undefined,
      EndDate: spec.endAt ? new Date(spec.endAt) : undefined,
      FlexibleTimeWindow: { Mode: "OFF" as const },
      Target: {
        Arn: spec.target.arn,
        RoleArn: spec.target.roleArn,
        Input: spec.target.input,
        DeadLetterConfig: spec.target.deadLetterArn
          ? { Arn: spec.target.deadLetterArn }
          : undefined,
        RetryPolicy: {
          MaximumRetryAttempts: spec.target.maxRetryAttempts,
          MaximumEventAgeInSeconds: spec.target.maxEventAgeSeconds,
        },
      },
    };
  }
}

function toSpec(s: GetScheduleCommandOutput): ScheduleSpec {
  return {
    name: s.Name as string,
    description: s.Description || null,
    expression: s.ScheduleExpression as string,
    timezone: s.ScheduleExpressionTimezone ?? "UTC",
    state: s.State === "DISABLED" ? "DISABLED" : "ENABLED",
    startAt: s.StartDate?.toISOString() ?? null,
    endAt: s.EndDate?.toISOString() ?? null,
    target: targetOf(s.Target),
  };
}

function targetOf(t: GetScheduleCommandOutput["Target"]): ScheduleSpec["target"] {
  const retry = t?.RetryPolicy ?? {};
  return {
    arn: t?.Arn ?? "",
    roleArn: t?.RoleArn ?? "",
    input: t?.Input ?? "",
    deadLetterArn: t?.DeadLetterConfig?.Arn ?? null,
    maxRetryAttempts: retry.MaximumRetryAttempts ?? DEFAULT_MAX_RETRY_ATTEMPTS,
    maxEventAgeSeconds: retry.MaximumEventAgeInSeconds ?? DEFAULT_MAX_EVENT_AGE_SECONDS,
  };
}
