import { ConcurrencyPolicy, NotificationEvent, TriggerRule } from "@job-jockey/proto";
import { describe, expect, it } from "vitest";
import { jobYaml, pipelineYaml } from "../src/document.ts";
import { job, pipeline } from "./support/console.tsx";

describe("jobYaml", () => {
  it("writes a job as its file under config/jobs", () => {
    expect(jobYaml(job())).toBe(
      `apiVersion: job-jockey/v1
kind: Job
metadata:
  name: extract
  ownerTeam: platform
  description: Extracts things
spec:
  runner: lambda
  target:
    functionArn: arn:aws:lambda:ap-northeast-1:000000000000:function:extract
  input:
    step: extract
  timeoutSeconds: 300
  retry:
    maxAttempts: 2
    intervalSeconds: 30
    backoffRate: 2
  logs:
    logGroup: /aws/lambda/extract
  concurrency:
    policy: skip
    max: 1
  schedules:
    - name: every-5-minutes
      description: Keeps the extract fresh
      rate: 5 minutes
      timezone: UTC
  manualRun:
    overridable:
      - input
      - timeoutSeconds
`,
    );
  });

  it("writes ECS targets, schedules and notifications as in config/", () => {
    expect(
      jobYaml(
        job({
          description: undefined,
          target: {
            case: "ecs",
            value: {
              clusterArn: "arn:aws:ecs:ap-northeast-1:000000000000:cluster/jobs",
              taskDefinitionArn: "arn:aws:ecs:ap-northeast-1:000000000000:task-definition/t:3",
              containerName: "main",
              subnets: ["subnet-0a"],
              securityGroups: ["sg-0b"],
            },
          },
          input: {},
          retry: { maxAttempts: 0, intervalSeconds: 30, backoffRate: 2 },
          concurrency: { policy: ConcurrencyPolicy.QUEUE, max: 2, maxWaitSeconds: 600 },
          logGroup: undefined,
          manualRun: { overridable: [] },
          notifications: [
            {
              on: [NotificationEvent.FAILURE, NotificationEvent.LONG_RUNNING],
              destination: "alerts",
              longRunningAfterSeconds: 600,
            },
          ],
          schedules: [
            {
              name: "weekday-morning",
              description: "Weekday mornings",
              expression: "cron(0 9 ? * MON-FRI *)",
              timezone: "Asia/Tokyo",
              enabled: false,
              input: { day: "today" },
              startAt: "2026-11-01T00:00:00+09:00",
              activationMaxMinutes: 30,
            },
            // Not something config/ can write; shown as it is.
            { name: "odd", expression: "at(2026-11-01T00:00:00)", timezone: "UTC", enabled: true },
          ],
        }),
      ),
    ).toBe(
      `apiVersion: job-jockey/v1
kind: Job
metadata:
  name: extract
  ownerTeam: platform
spec:
  runner: ecs
  target:
    clusterArn: arn:aws:ecs:ap-northeast-1:000000000000:cluster/jobs
    taskDefinitionArn: arn:aws:ecs:ap-northeast-1:000000000000:task-definition/t:3
    containerName: main
    subnets:
      - subnet-0a
    securityGroups:
      - sg-0b
  timeoutSeconds: 300
  concurrency:
    policy: queue
    max: 2
    maxWaitSeconds: 600
  schedules:
    - name: weekday-morning
      description: Weekday mornings
      cron: 0 9 ? * MON-FRI *
      timezone: Asia/Tokyo
      enabled: false
      input:
        day: today
      startAt: 2026-11-01T00:00:00+09:00
      activation:
        maxMinutes: 30
    - name: odd
      expression: at(2026-11-01T00:00:00)
      timezone: UTC
  notifications:
    - on:
        - failure
        - long_running
      destination: alerts
      longRunningAfterSeconds: 600
`,
    );
  });
});

describe("pipelineYaml", () => {
  it("writes a pipeline as its file under config/pipelines", () => {
    const p = pipeline();
    const load = p.nodes[2];
    if (load) {
      load.triggerRule = TriggerRule.ALL_DONE;
      load.input = { mode: "full" };
    }
    expect(pipelineYaml(p)).toBe(
      `apiVersion: job-jockey/v1
kind: Pipeline
metadata:
  name: etl
  ownerTeam: platform
  description: Two extracts fan in to load
spec:
  nodes:
    - id: extract-orders
      job: extract
    - id: extract-customers
      job: extract
    - id: load
      job: load
      dependsOn:
        - extract-orders
        - extract-customers
      triggerRule: all_done
      input:
        mode: full
  timeoutSeconds: 3600
  concurrency:
    policy: allow
    max: 1
  manualRun:
    overridable:
      - input
`,
    );
  });
});
