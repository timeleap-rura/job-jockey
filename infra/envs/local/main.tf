# AWS resources for local development, applied to MiniStack by `pnpm dev` (docs/design.md §2.9).
# Uses the same scheduler and runner modules as the AWS environments, so schedules start the real
# job-runner state machine and pipeline-starter, whose Lambdas (bundles from `pnpm build`) run
# inside MiniStack. The
# Lambdas of config_sync are not deployed: `jojo --local` runs the same code in-process instead.
terraform {
  required_version = ">= 1.10"

  required_providers {
    aws     = { source = "hashicorp/aws", version = "~> 6.0" }
    archive = { source = "hashicorp/archive", version = "~> 2.7" }
  }
}

variable "endpoint" {
  description = "MiniStack endpoint (compose.yaml)."
  type        = string
  default     = "http://localhost:45660"
}

variable "slack_webhook_url" {
  description = "Where the notifier inside MiniStack posts Slack messages."
  type        = string
  default     = "http://host.docker.internal:8787/__dev/slack"
}

variable "database_url" {
  description = "PostgreSQL as the Lambdas inside MiniStack reach it (the compose service name)."
  type        = string
  default     = "postgres://job_jockey:job_jockey@postgres:5432/job_jockey"
}

variable "otlp_endpoint" {
  description = "Jaeger (compose.yaml) as the Lambdas inside MiniStack reach it. Empty: no traces."
  type        = string
  default     = "http://jaeger:4318"
}

provider "aws" {
  region                      = "ap-northeast-1"
  access_key                  = "test"
  secret_key                  = "test"
  skip_credentials_validation = true
  skip_metadata_api_check     = true
  skip_requesting_account_id  = true
  s3_use_path_style           = true

  endpoints {
    ecs            = var.endpoint
    events         = var.endpoint
    iam            = var.endpoint
    lambda         = var.endpoint
    logs           = var.endpoint
    s3             = var.endpoint
    scheduler      = var.endpoint
    secretsmanager = var.endpoint
    sfn            = var.endpoint
    sqs            = var.endpoint
    sts            = var.endpoint
  }
}

locals {
  name                  = "job-jockey-local"
  repo_root             = "${path.module}/../../.."
  telemetry_environment = var.otlp_endpoint == "" ? {} : { OTEL_EXPORTER_OTLP_ENDPOINT = var.otlp_endpoint }
}

module "scheduler" {
  source = "../../modules/scheduler"
  name   = local.name
}

module "notifications" {
  source              = "../../modules/notifications"
  name                = local.name
  notifier_source_dir = "${local.repo_root}/apps/workers/dist/notifier"
  console_url         = "http://localhost:5173"

  telemetry_environment = local.telemetry_environment
}

module "runner" {
  source                      = "../../modules/runner"
  name                        = local.name
  runner_steps_source_dir     = "${local.repo_root}/apps/workers/dist/runner-steps"
  orchestrator_source_dir     = "${local.repo_root}/apps/workers/dist/orchestrator"
  pipeline_starter_source_dir = "${local.repo_root}/apps/workers/dist/pipeline-starter"
  environment                 = { DATABASE_URL = var.database_url }
  telemetry_environment       = local.telemetry_environment

  notification_environment  = module.notifications.environment
  notification_policy_jsons = [module.notifications.send_policy_json]
}

# A job target for packages/local-stack/config.
data "archive_file" "sample_job" {
  type        = "zip"
  source_dir  = "${path.module}/sample-job"
  output_path = "${path.module}/.build/sample-job.zip"
}

resource "aws_iam_role" "sample_job" {
  name = "job-jockey-local-sample-job"
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Action = "sts:AssumeRole", Principal = { Service = "lambda.amazonaws.com" } }]
  })
}

resource "aws_lambda_function" "sample_job" {
  function_name    = "sample-job"
  role             = aws_iam_role.sample_job.arn
  runtime          = "nodejs24.x"
  handler          = "index.handler"
  timeout          = 300
  filename         = data.archive_file.sample_job.output_path
  source_code_hash = data.archive_file.sample_job.output_base64sha256
  tags             = { "job-jockey:managed" = "true" }
}

resource "aws_secretsmanager_secret" "local_alerts" {
  name                    = "job-jockey/slack/local-alerts"
  recovery_window_in_days = 0
}

resource "aws_secretsmanager_secret_version" "local_alerts" {
  secret_id = aws_secretsmanager_secret.local_alerts.id
  # local-stack's stand-in for Slack (packages/local-stack/src/routes.ts), as the notifier inside
  # MiniStack reaches it (compose.yaml maps host.docker.internal).
  secret_string = var.slack_webhook_url
}

# Where `pnpm dev:retention` archives old executions. The retention Lambda itself is not deployed:
# it runs in-process like the config_sync ones.
resource "aws_s3_bucket" "archive" {
  bucket        = "job-jockey-local-archive"
  force_destroy = true
}

# Read by packages/local-stack (jojo and the API) and the e2e suite.
output "environment" {
  value = merge(
    module.scheduler.environment,
    module.runner.environment,
    module.notifications.environment,
    { AWS_ENDPOINT_URL = var.endpoint, ARCHIVE_BUCKET = aws_s3_bucket.archive.bucket },
  )
}
