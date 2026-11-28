# Slack notifications (docs/design.md §2.7): the queue producers (the orchestrator and the
# reconciler) put messages on, its dead-letter queue, and the notifier Lambda that posts them to the
# destinations' Incoming Webhooks. Also applied to MiniStack for local development (infra/envs/local).
terraform {
  required_providers {
    aws = { source = "hashicorp/aws", version = "~> 6.0" }
  }
}

variable "permissions_boundary" {
  description = "Permissions boundary set on the IAM roles this module creates (output workload_boundary_arn of infra/bootstrap). None when null."
  type        = string
  default     = null
}

variable "name" {
  type = string
}

variable "notifier_source_dir" {
  type = string
}

variable "console_url" {
  description = "Messages link to executions and pipeline runs in the console."
  type        = string
}

variable "telemetry_environment" {
  description = "Where the Lambdas send their spans (OTEL_* variables, docs/design.md §2.11). None when empty."
  type        = map(string)
  default     = {}
}

variable "max_receive_count" {
  description = "Deliveries of a message before it goes to the dead-letter queue."
  type        = number
  default     = 5
}

data "aws_caller_identity" "current" {}
data "aws_region" "current" {}

locals {
  account_id = data.aws_caller_identity.current.account_id
  region     = data.aws_region.current.region
}

resource "aws_sqs_queue" "dead_letter" {
  name                      = "${var.name}-notifications-dlq"
  message_retention_seconds = 1209600
  sqs_managed_sse_enabled   = true
}

resource "aws_sqs_queue" "notifications" {
  name = "${var.name}-notifications"
  # Longer than the notifier's timeout, so a message is not delivered twice while it is handled.
  visibility_timeout_seconds = 90
  message_retention_seconds  = 345600
  sqs_managed_sse_enabled    = true
  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.dead_letter.arn
    maxReceiveCount     = var.max_receive_count
  })
}

module "notifier" {
  source      = "../lambda_function"
  name        = "${var.name}-notifier"
  source_dir  = var.notifier_source_dir
  environment = var.telemetry_environment
  timeout     = 30
  policy_jsons = [jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:GetQueueAttributes"]
        Resource = aws_sqs_queue.notifications.arn
      },
      {
        # Webhook URLs; config apply only accepts secret names under this prefix.
        Effect   = "Allow"
        Action   = "secretsmanager:GetSecretValue"
        Resource = "arn:aws:secretsmanager:${local.region}:${local.account_id}:secret:job-jockey/*"
      },
    ]
  })]

  permissions_boundary = var.permissions_boundary
}

resource "aws_lambda_event_source_mapping" "notifier" {
  event_source_arn        = aws_sqs_queue.notifications.arn
  function_name           = module.notifier.arn
  batch_size              = 10
  function_response_types = ["ReportBatchItemFailures"]
}

# For producers: environment variables read by notificationDepsFromEnv
# (packages/core/src/adapters/aws/runtime.ts), and the permission to queue messages.
output "environment" {
  value = {
    NOTIFICATION_QUEUE_URL = aws_sqs_queue.notifications.url
    CONSOLE_URL            = var.console_url
  }
}

output "send_policy_json" {
  value = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Action = "sqs:SendMessage", Resource = aws_sqs_queue.notifications.arn }]
  })
}

output "notifier_policy_jsons" {
  value = module.notifier.policy_jsons
}

output "notifier_function_name" {
  value = module.notifier.function_name
}

output "queue_name" {
  value = aws_sqs_queue.notifications.name
}

output "dead_letter_queue_name" {
  value = aws_sqs_queue.dead_letter.name
}
