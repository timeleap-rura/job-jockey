mock_provider "aws" {
  mock_resource "aws_sns_topic" {
    defaults = { arn = "arn:aws:sns:ap-northeast-1:123456789012:alarms" }
  }
  mock_data "aws_region" {
    defaults = { region = "ap-northeast-1" }
  }
}

variables {
  name                     = "job-scheduler-test"
  function_names           = { api = "fn-api", orchestrator = "fn-orchestrator", notifier = "fn-notifier" }
  reconciler_function_name = "fn-reconciler"
  dead_letter_queues       = { notifications = "q-notifications-dlq", scheduler = "q-scheduler-dlq" }
  job_runner_arn           = "arn:aws:states:ap-northeast-1:123456789012:stateMachine:job-runner"
  alb_arn_suffix           = "app/api/123"
  target_group_arn_suffix  = "targetgroup/api/456"
  db_cluster_identifier    = "db"
  alarm_emails             = ["oncall@example.com"]
}

run "every_system_lambda_and_dead_letter_queue_is_alarmed" {
  command = apply

  assert {
    condition     = toset([for a in aws_cloudwatch_metric_alarm.lambda_errors : a.dimensions.FunctionName]) == toset(["fn-api", "fn-orchestrator", "fn-notifier"])
    error_message = "Each system Lambda must have an error alarm."
  }

  assert {
    condition     = toset([for a in aws_cloudwatch_metric_alarm.dead_letters : a.dimensions.QueueName]) == toset(["q-notifications-dlq", "q-scheduler-dlq"])
    error_message = "Each dead-letter queue must have an alarm."
  }

  assert {
    condition = alltrue(concat(
      [for a in values(aws_cloudwatch_metric_alarm.lambda_errors) : a.alarm_actions == toset([aws_sns_topic.alarms.arn])],
      [for a in values(aws_cloudwatch_metric_alarm.dead_letters) : a.alarm_actions == toset([aws_sns_topic.alarms.arn])],
      [for a in [aws_cloudwatch_metric_alarm.api_5xx, aws_cloudwatch_metric_alarm.db_capacity, aws_cloudwatch_metric_alarm.reconciler_not_running] : a.alarm_actions == toset([aws_sns_topic.alarms.arn])],
    ))
    error_message = "Every alarm must notify the alarm topic."
  }

  assert {
    condition     = [for s in aws_sns_topic_subscription.email : s.endpoint] == ["oncall@example.com"]
    error_message = "The configured addresses must be subscribed."
  }
}

run "a_reconciler_that_stops_running_is_noticed" {
  command = apply

  assert {
    condition = (
      aws_cloudwatch_metric_alarm.reconciler_not_running.treat_missing_data == "breaching" &&
      aws_cloudwatch_metric_alarm.reconciler_not_running.comparison_operator == "LessThanThreshold" &&
      aws_cloudwatch_metric_alarm.reconciler_not_running.period == 600
    )
    error_message = "No invocations (missing data) must raise the alarm."
  }

  assert {
    condition     = length(jsondecode(aws_cloudwatch_dashboard.this.dashboard_body).widgets) == 6
    error_message = "The dashboard must have its widgets."
  }
}
