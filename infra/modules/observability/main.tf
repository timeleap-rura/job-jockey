# Dashboard and alarms for the system itself (docs/design.md §2.10). Failures of jobs are reported
# to their owners through Slack notifications; these alarms are about the scheduler: its Lambdas
# failing, messages it could not deliver, the API answering with errors, the reconciler not
# running, and the database running out of capacity.
terraform {
  required_providers {
    aws = { source = "hashicorp/aws", version = "~> 6.0" }
  }
}

variable "name" {
  type = string
}

variable "function_names" {
  description = "The system's Lambda functions, by role (alarmed on errors)."
  type        = map(string)
}

variable "reconciler_function_name" {
  type = string
}

variable "reconcile_interval_minutes" {
  description = "How often the reconciler runs (config_sync's reconcile_schedule)."
  type        = number
  default     = 10
}

variable "dead_letter_queues" {
  description = "Dead-letter queues by role: any message in them was not delivered."
  type        = map(string)
}

variable "job_runner_arn" {
  type = string
}

variable "alb_arn_suffix" {
  type = string
}

variable "target_group_arn_suffix" {
  type = string
}

variable "db_cluster_identifier" {
  type = string
}

variable "alarm_emails" {
  description = "Addresses subscribed to the alarm topic (each confirms the subscription by mail)."
  type        = list(string)
  default     = []
}

data "aws_region" "current" {}

locals {
  region = data.aws_region.current.region
  alarm  = { alarm_actions = [aws_sns_topic.alarms.arn], ok_actions = [aws_sns_topic.alarms.arn] }
}

resource "aws_sns_topic" "alarms" {
  name              = "${var.name}-alarms"
  kms_master_key_id = "alias/aws/sns"
}

resource "aws_sns_topic_subscription" "email" {
  for_each  = toset(var.alarm_emails)
  topic_arn = aws_sns_topic.alarms.arn
  protocol  = "email"
  endpoint  = each.value
}

resource "aws_cloudwatch_metric_alarm" "lambda_errors" {
  for_each            = var.function_names
  alarm_name          = "${var.name}-${each.key}-errors"
  alarm_description   = "The ${each.key} Lambda (${each.value}) failed. Its log group has the details."
  namespace           = "AWS/Lambda"
  metric_name         = "Errors"
  dimensions          = { FunctionName = each.value }
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm.alarm_actions
  ok_actions          = local.alarm.ok_actions
}

resource "aws_cloudwatch_metric_alarm" "reconciler_not_running" {
  alarm_name          = "${var.name}-reconciler-not-running"
  alarm_description   = "The reconciler has not run for three of its intervals: missed events and schedules are not repaired."
  namespace           = "AWS/Lambda"
  metric_name         = "Invocations"
  dimensions          = { FunctionName = var.reconciler_function_name }
  statistic           = "Sum"
  period              = var.reconcile_interval_minutes * 60
  evaluation_periods  = 3
  threshold           = 1
  comparison_operator = "LessThanThreshold"
  treat_missing_data  = "breaching"
  alarm_actions       = local.alarm.alarm_actions
  ok_actions          = local.alarm.ok_actions
}

resource "aws_cloudwatch_metric_alarm" "dead_letters" {
  for_each            = var.dead_letter_queues
  alarm_name          = "${var.name}-${each.key}-dead-letters"
  alarm_description   = "Messages in ${each.value} were not delivered (${each.key}). Inspect them, then redrive or delete them."
  namespace           = "AWS/SQS"
  metric_name         = "ApproximateNumberOfMessagesVisible"
  dimensions          = { QueueName = each.value }
  statistic           = "Maximum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm.alarm_actions
  ok_actions          = local.alarm.ok_actions
}

resource "aws_cloudwatch_metric_alarm" "api_5xx" {
  alarm_name          = "${var.name}-api-5xx"
  alarm_description   = "The API answered with server errors (unexpected errors are logged by the API Lambda)."
  namespace           = "AWS/ApplicationELB"
  metric_name         = "HTTPCode_Target_5XX_Count"
  dimensions          = { LoadBalancer = var.alb_arn_suffix, TargetGroup = var.target_group_arn_suffix }
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 5
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm.alarm_actions
  ok_actions          = local.alarm.ok_actions
}

resource "aws_cloudwatch_metric_alarm" "db_capacity" {
  alarm_name          = "${var.name}-db-capacity"
  alarm_description   = "Aurora Serverless is near its maximum capacity (ACUUtilization); raise max_capacity."
  namespace           = "AWS/RDS"
  metric_name         = "ACUUtilization"
  dimensions          = { DBClusterIdentifier = var.db_cluster_identifier }
  statistic           = "Average"
  period              = 300
  evaluation_periods  = 3
  threshold           = 90
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm.alarm_actions
  ok_actions          = local.alarm.ok_actions
}

resource "aws_cloudwatch_dashboard" "this" {
  dashboard_name = var.name
  dashboard_body = jsonencode({
    widgets = [
      {
        type = "metric", x = 0, y = 0, width = 12, height = 6
        properties = {
          title  = "Job runs (job-runner executions)"
          region = local.region
          stat   = "Sum"
          period = 300
          metrics = [
            for m in ["ExecutionsStarted", "ExecutionsSucceeded", "ExecutionsFailed", "ExecutionsTimedOut", "ExecutionsAborted"] :
            ["AWS/States", m, "StateMachineArn", var.job_runner_arn]
          ]
        }
      },
      {
        type = "metric", x = 12, y = 0, width = 12, height = 6
        properties = {
          title   = "System Lambda errors"
          region  = local.region
          stat    = "Sum"
          period  = 300
          metrics = [for role, fn in var.function_names : ["AWS/Lambda", "Errors", "FunctionName", fn, { label = role }]]
        }
      },
      {
        type = "metric", x = 0, y = 6, width = 12, height = 6
        properties = {
          title  = "API (ALB)"
          region = local.region
          period = 300
          metrics = [
            ["AWS/ApplicationELB", "RequestCount", "LoadBalancer", var.alb_arn_suffix, "TargetGroup", var.target_group_arn_suffix, { stat = "Sum" }],
            ["AWS/ApplicationELB", "HTTPCode_Target_5XX_Count", "LoadBalancer", var.alb_arn_suffix, "TargetGroup", var.target_group_arn_suffix, { stat = "Sum" }],
            ["AWS/ApplicationELB", "TargetResponseTime", "LoadBalancer", var.alb_arn_suffix, "TargetGroup", var.target_group_arn_suffix, { stat = "p95", yAxis = "right" }],
          ]
        }
      },
      {
        type = "metric", x = 12, y = 6, width = 12, height = 6
        properties = {
          title   = "Dead-letter queues"
          region  = local.region
          stat    = "Maximum"
          period  = 300
          metrics = [for role, q in var.dead_letter_queues : ["AWS/SQS", "ApproximateNumberOfMessagesVisible", "QueueName", q, { label = role }]]
        }
      },
      {
        type = "metric", x = 0, y = 12, width = 12, height = 6
        properties = {
          title  = "Database (Aurora Serverless v2)"
          region = local.region
          period = 300
          metrics = [
            ["AWS/RDS", "ServerlessDatabaseCapacity", "DBClusterIdentifier", var.db_cluster_identifier, { stat = "Average" }],
            ["AWS/RDS", "ACUUtilization", "DBClusterIdentifier", var.db_cluster_identifier, { stat = "Average", yAxis = "right" }],
          ]
        }
      },
      {
        type = "metric", x = 12, y = 12, width = 12, height = 6
        properties = {
          title   = "System Lambda duration (p95)"
          region  = local.region
          stat    = "p95"
          period  = 300
          metrics = [for role, fn in var.function_names : ["AWS/Lambda", "Duration", "FunctionName", fn, { label = role }]]
        }
      },
    ]
  })
}

output "alarm_topic_arn" {
  value = aws_sns_topic.alarms.arn
}

output "dashboard_name" {
  value = aws_cloudwatch_dashboard.this.dashboard_name
}

output "alarmed_functions" {
  value = { for role, a in aws_cloudwatch_metric_alarm.lambda_errors : role => a.dimensions.FunctionName }
}

output "alarmed_dead_letter_queues" {
  value = { for role, a in aws_cloudwatch_metric_alarm.dead_letters : role => a.dimensions.QueueName }
}
