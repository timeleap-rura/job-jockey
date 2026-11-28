// Builders for config files used across the config tests.
import type { ConfigFiles } from "../../src/config/load.ts";

export const ACCOUNT = "123456789012";
export const REGION = "ap-northeast-1";
export const functionArn = (name: string) => `arn:aws:lambda:${REGION}:${ACCOUNT}:function:${name}`;

const indent = (text: string, n: number) =>
  text
    .split("\n")
    .map((l) => (l ? " ".repeat(n) + l : l))
    .join("\n");

export const envFile = (env: string, spec = "") => `apiVersion: job-jockey/v1
kind: Environment
metadata:
  name: ${env}
${spec ? `spec:\n${indent(spec, 2)}` : ""}`;

export const jobFile = (name: string, spec = "") => `apiVersion: job-jockey/v1
kind: Job
metadata:
  name: ${name}
  ownerTeam: platform
spec:
  runner: lambda
  target:
    functionArn: arn:aws:lambda:${REGION}:\${AWS_ACCOUNT_ID}:function:${name}
${indent(spec, 2)}`;

export const pipelineFile = (name: string, spec: string) => `apiVersion: job-jockey/v1
kind: Pipeline
metadata:
  name: ${name}
  ownerTeam: platform
spec:
${indent(spec, 2)}`;

export const destinationFile = (name: string) => `apiVersion: job-jockey/v1
kind: NotificationDestination
metadata:
  name: ${name}
spec:
  slack:
    webhookSecret: job-jockey/slack/${name}
    channelLabel: "#${name}"`;

// A small but complete config: two jobs, a pipeline and a destination.
export function baseFiles(): ConfigFiles {
  return {
    "envs/dev.yaml": envFile(
      "dev",
      `variables:\n  AWS_REGION: ${REGION}\n  AWS_ACCOUNT_ID: "${ACCOUNT}"`,
    ),
    "jobs/ingest.yaml": jobFile(
      "ingest",
      `schedules:
  - name: hourly
    rate: 1 hour
notifications:
  - on: [failure]
    destination: alerts`,
    ),
    "jobs/report.yaml": jobFile("report"),
    "pipelines/nightly.yaml": pipelineFile(
      "nightly",
      `nodes:
  - id: ingest
    job: ingest
  - id: report
    job: report
    dependsOn: [ingest]
schedules:
  - name: nightly
    cron: "0 2 * * ? *"
    timezone: Asia/Tokyo`,
    ),
    "notifications/alerts.yaml": destinationFile("alerts"),
  };
}
