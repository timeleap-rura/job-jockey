// The conversions that the database-backed tests do not reach.
import { create, toJson } from "@bufbuild/protobuf";
import type { ExecutionView, JobView } from "@job-jockey/core/executions";
import { ExecutionSchema, JobSchema } from "@job-jockey/proto";
import { describe, expect, it } from "vitest";
import { executionOf, jobOf } from "../src/convert.ts";

describe("jobOf", () => {
  it("converts ECS targets, queueing and notifications", () => {
    const job: JobView = {
      name: "report",
      description: "Monthly report",
      ownerTeam: "finance",
      runner: "ecs",
      target: {
        clusterArn: "arn:aws:ecs:ap-northeast-1:123456789012:cluster/main",
        taskDefinitionArn: "arn:aws:ecs:ap-northeast-1:123456789012:task-definition/report:3",
        containerName: "app",
        subnets: ["subnet-1"],
        securityGroups: ["sg-1"],
        assignPublicIp: false,
      },
      input: {},
      timeoutSeconds: 600,
      retry: { maxAttempts: 2, intervalSeconds: 30, backoffRate: 1.5 },
      concurrency: { policy: "queue", max: 1, maxWaitSeconds: 3600 },
      notifications: [
        { on: ["failure", "long_running"], destination: "alerts", longRunningAfterSeconds: 900 },
      ],
      manualRun: { overridable: ["input", "timeoutSeconds"] },
      logGroup: null,
      schedules: [],
      updatedAt: "2026-10-01T00:00:00.000Z",
      runningCount: 2,
      pendingCount: 1,
    };
    expect(toJson(JobSchema, create(JobSchema, jobOf(job)))).toEqual({
      name: "report",
      description: "Monthly report",
      ownerTeam: "finance",
      ecs: {
        clusterArn: "arn:aws:ecs:ap-northeast-1:123456789012:cluster/main",
        taskDefinitionArn: "arn:aws:ecs:ap-northeast-1:123456789012:task-definition/report:3",
        containerName: "app",
        subnets: ["subnet-1"],
        securityGroups: ["sg-1"],
      },
      input: {},
      timeoutSeconds: 600,
      retry: { maxAttempts: 2, intervalSeconds: 30, backoffRate: 1.5 },
      concurrency: { policy: "CONCURRENCY_POLICY_QUEUE", max: 1, maxWaitSeconds: 3600 },
      notifications: [
        {
          on: ["NOTIFICATION_EVENT_FAILURE", "NOTIFICATION_EVENT_LONG_RUNNING"],
          destination: "alerts",
          longRunningAfterSeconds: 900,
        },
      ],
      manualRun: { overridable: ["OVERRIDABLE_FIELD_INPUT", "OVERRIDABLE_FIELD_TIMEOUT_SECONDS"] },
      updatedAt: "2026-10-01T00:00:00Z",
      runningCount: 2,
      pendingCount: 1,
    });
  });
});

describe("executionOf", () => {
  it("converts attempts, errors and the output", () => {
    const execution: ExecutionView = {
      id: "e1",
      job: "report",
      trigger: "scheduled",
      triggeredBy: "schedule:monthly",
      schedule: "monthly",
      pipelineRunId: null,
      nodeId: null,
      status: "SUCCEEDED",
      override: null,
      input: { month: "2026-09" },
      timeoutSeconds: 600,
      error: null,
      output: { rows: 3, files: ["a.csv"] },
      attempts: [
        {
          attempt: 1,
          status: "FAILED",
          startedAt: "2026-10-01T00:00:00.000Z",
          finishedAt: "2026-10-01T00:01:00.000Z",
          error: { error: "States.TaskFailed", cause: "boom" },
          requestId: null,
          taskArn: "arn:aws:ecs:ap-northeast-1:123456789012:task/main/abc",
        },
      ],
      scheduledAt: "2026-10-01T00:00:00.000Z",
      queuedAt: null,
      startedAt: "2026-10-01T00:00:00.000Z",
      finishedAt: "2026-10-01T00:02:00.000Z",
      createdAt: "2026-10-01T00:00:00.000Z",
    };
    expect(toJson(ExecutionSchema, create(ExecutionSchema, executionOf(execution)))).toMatchObject({
      trigger: "TRIGGER_SCHEDULED",
      status: "EXECUTION_STATUS_SUCCEEDED",
      output: { rows: 3, files: ["a.csv"] },
      attempts: [
        {
          attempt: 1,
          status: "EXECUTION_STATUS_FAILED",
          error: { error: "States.TaskFailed", cause: "boom" },
          taskArn: "arn:aws:ecs:ap-northeast-1:123456789012:task/main/abc",
        },
      ],
    });
  });
});
