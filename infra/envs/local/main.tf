# AWS resources for local development, applied to MiniStack by `pnpm dev` (docs/design.md §2.9).
# Uses the same scheduler module as the AWS environments. The Lambdas of config_sync are not
# deployed: `jobctl --local` runs the same code in-process instead.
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

provider "aws" {
  region                      = "ap-northeast-1"
  access_key                  = "test"
  secret_key                  = "test"
  skip_credentials_validation = true
  skip_metadata_api_check     = true
  skip_requesting_account_id  = true

  endpoints {
    ecs            = var.endpoint
    events         = var.endpoint
    iam            = var.endpoint
    lambda         = var.endpoint
    logs           = var.endpoint
    scheduler      = var.endpoint
    secretsmanager = var.endpoint
    sqs            = var.endpoint
    sts            = var.endpoint
  }
}

module "scheduler" {
  source = "../../modules/scheduler"
  name   = "job-scheduler-local"
}

# A job target for packages/local-stack/config.
data "archive_file" "sample_job" {
  type        = "zip"
  source_dir  = "${path.module}/sample-job"
  output_path = "${path.module}/.build/sample-job.zip"
}

resource "aws_iam_role" "sample_job" {
  name = "job-scheduler-local-sample-job"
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
  filename         = data.archive_file.sample_job.output_path
  source_code_hash = data.archive_file.sample_job.output_base64sha256
  tags             = { "job-scheduler:managed" = "true" }
}

resource "aws_secretsmanager_secret" "local_alerts" {
  name                    = "job-scheduler/slack/local-alerts"
  recovery_window_in_days = 0
}

resource "aws_secretsmanager_secret_version" "local_alerts" {
  secret_id     = aws_secretsmanager_secret.local_alerts.id
  secret_string = "http://localhost:9/not-a-real-webhook"
}

# Read by packages/local-stack/src/apply-config.ts.
output "environment" {
  value = merge(module.scheduler.environment, { AWS_ENDPOINT_URL = var.endpoint })
}
