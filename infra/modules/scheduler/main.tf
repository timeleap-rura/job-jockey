# EventBridge Scheduler for the jobs and pipelines in config/ (docs/design.md §2): the schedule
# group, the role schedules run as, their dead-letter queue, and the IAM policies for syncing them.
# Also applied to MiniStack for local development (infra/envs/local).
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

data "aws_caller_identity" "current" {}
data "aws_region" "current" {}

locals {
  account_id = data.aws_caller_identity.current.account_id
  region     = data.aws_region.current.region
  # Created by later milestones; the names are fixed so schedules can point at them already.
  job_runner_arn       = "arn:aws:states:${local.region}:${local.account_id}:stateMachine:${var.name}-job-runner"
  pipeline_starter_arn = "arn:aws:lambda:${local.region}:${local.account_id}:function:${var.name}-pipeline-starter"
}

# Dedicated to schedules managed from config/ (docs/design.md §4). config-apply and the reconciler
# delete every schedule in this group that the database does not have, so do not add schedules to it
# from Terraform (aws_scheduler_schedule) or by hand: they are deleted within 10 minutes. Schedules
# that are not jobs belong in a group of their own. Schedules cannot be tagged, so the tag on the
# group is what marks them as managed by job-jockey.
resource "aws_scheduler_schedule_group" "this" {
  name = var.name
  tags = { "job-jockey:managed" = "true" }
}

resource "aws_sqs_queue" "dead_letter" {
  name                      = "${var.name}-scheduler-dlq"
  message_retention_seconds = 1209600
  sqs_managed_sse_enabled   = true
}

resource "aws_iam_role" "scheduler" {
  name = "${var.name}-scheduler"
  path = "/job-jockey/system/"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "scheduler.amazonaws.com" }
      Condition = { StringEquals = { "aws:SourceAccount" = local.account_id } }
    }]
  })

  permissions_boundary = var.permissions_boundary
}

resource "aws_iam_role_policy" "scheduler" {
  name = "start-targets"
  role = aws_iam_role.scheduler.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = "states:StartExecution", Resource = local.job_runner_arn },
      { Effect = "Allow", Action = "lambda:InvokeFunction", Resource = local.pipeline_starter_arn },
      { Effect = "Allow", Action = "sqs:SendMessage", Resource = aws_sqs_queue.dead_letter.arn },
    ]
  })
}

# Environment variables read by configServiceFromEnv (packages/core/src/adapters/aws/runtime.ts).
output "environment" {
  value = {
    AWS_ACCOUNT_ID       = local.account_id
    SCHEDULE_GROUP       = aws_scheduler_schedule_group.this.name
    JOB_RUNNER_ARN       = local.job_runner_arn
    PIPELINE_STARTER_ARN = local.pipeline_starter_arn
    SCHEDULER_ROLE_ARN   = aws_iam_role.scheduler.arn
    SCHEDULER_DLQ_ARN    = aws_sqs_queue.dead_letter.arn
  }
}

# Writing schedules, limited to this system's group.
output "sync_policy_json" {
  value = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["scheduler:CreateSchedule", "scheduler:UpdateSchedule", "scheduler:DeleteSchedule", "scheduler:GetSchedule"]
        Resource = "arn:aws:scheduler:${local.region}:${local.account_id}:schedule/${aws_scheduler_schedule_group.this.name}/*"
      },
      # ListSchedules does not support resource-level permissions.
      { Effect = "Allow", Action = "scheduler:ListSchedules", Resource = "*" },
      {
        Effect    = "Allow"
        Action    = "iam:PassRole"
        Resource  = aws_iam_role.scheduler.arn
        Condition = { StringEquals = { "iam:PassedToService" = "scheduler.amazonaws.com" } }
      },
    ]
  })
}

# Updating the schedules config apply created, but not creating or deleting them: the API turns a
# schedule on and off when operators activate it (docs/design.md §4).
output "update_policy_json" {
  value = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = "scheduler:UpdateSchedule"
        Resource = "arn:aws:scheduler:${local.region}:${local.account_id}:schedule/${aws_scheduler_schedule_group.this.name}/*"
      },
      {
        Effect    = "Allow"
        Action    = "iam:PassRole"
        Resource  = aws_iam_role.scheduler.arn
        Condition = { StringEquals = { "iam:PassedToService" = "scheduler.amazonaws.com" } }
      },
    ]
  })
}

# Looking up job targets and notification secrets (the checks of config plan / apply).
output "inspect_policy_json" {
  value = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = "lambda:GetFunction"
        Resource = "arn:aws:lambda:${local.region}:${local.account_id}:function:*"
      },
      # DescribeTaskDefinition does not support resource-level permissions.
      { Effect = "Allow", Action = "ecs:DescribeTaskDefinition", Resource = "*" },
      {
        Effect   = "Allow"
        Action   = "ecs:DescribeClusters"
        Resource = "arn:aws:ecs:${local.region}:${local.account_id}:cluster/*"
      },
      {
        Effect   = "Allow"
        Action   = "secretsmanager:DescribeSecret"
        Resource = "arn:aws:secretsmanager:${local.region}:${local.account_id}:secret:job-jockey/*"
      },
    ]
  })
}

output "dead_letter_queue_name" {
  value = aws_sqs_queue.dead_letter.name
}
