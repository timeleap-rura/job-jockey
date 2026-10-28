mock_provider "aws" {
  mock_resource "aws_sns_topic" {
    defaults = { arn = "arn:aws:sns:ap-northeast-1:123456789012:alarms" }
  }
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::123456789012:role/job-jockey/system/chatbot" }
  }
  mock_resource "aws_kms_key" {
    defaults = { arn = "arn:aws:kms:ap-northeast-1:123456789012:key/mock" }
  }
  mock_data "aws_region" {
    defaults = { region = "ap-northeast-1" }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "123456789012" }
  }
}

variables {
  name                     = "job-jockey-test"
  function_names           = { api = "fn-api", orchestrator = "fn-orchestrator", notifier = "fn-notifier" }
  reconciler_function_name = "fn-reconciler"
  dead_letter_queues       = { notifications = "q-notifications-dlq", scheduler = "q-scheduler-dlq" }
  job_runner_arn           = "arn:aws:states:ap-northeast-1:123456789012:stateMachine:job-runner"
  alb_arn_suffix           = "app/api/123"
  target_group_arn_suffix  = "targetgroup/api/456"
  db_cluster_identifier    = "db"
  alarm_emails             = ["oncall@example.com"]
  alarm_slack_channels     = { ops = { team_id = "T0123456789", channel_id = "C0123456789" } }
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

run "cloudwatch_can_publish_to_the_alarm_topic" {
  command = apply

  assert {
    condition     = aws_sns_topic.alarms.kms_master_key_id == aws_kms_key.alarms.arn
    error_message = "The topic must use its own key: CloudWatch cannot use the AWS managed key of SNS."
  }

  assert {
    condition = anytrue([
      for st in jsondecode(aws_kms_key.alarms.policy).Statement :
      try(st.Principal.Service, "") == "cloudwatch.amazonaws.com" && contains(st.Action, "kms:GenerateDataKey*") && contains(st.Action, "kms:Decrypt")
    ])
    error_message = "The key policy must let CloudWatch encrypt messages for the topic."
  }
}

run "alarms_are_posted_to_slack" {
  command = apply

  assert {
    condition = (
      aws_chatbot_slack_channel_configuration.alarms["ops"].sns_topic_arns == toset([aws_sns_topic.alarms.arn]) &&
      aws_chatbot_slack_channel_configuration.alarms["ops"].slack_channel_id == "C0123456789" &&
      aws_chatbot_slack_channel_configuration.alarms["ops"].region == "us-west-2"
    )
    error_message = "The Slack channel must receive the alarm topic, from a region that has the API."
  }

  assert {
    condition     = tolist(aws_chatbot_slack_channel_configuration.alarms["ops"].guardrail_policy_arns) == tolist(["arn:aws:iam::aws:policy/CloudWatchReadOnlyAccess"])
    error_message = "The channel must not get the default AdministratorAccess guardrail."
  }
}

run "no_chatbot_role_without_slack_channels" {
  command = apply

  variables {
    alarm_slack_channels = {}
  }

  assert {
    condition     = length(aws_iam_role.chatbot) == 0 && length(aws_chatbot_slack_channel_configuration.alarms) == 0
    error_message = "Nothing for Slack must be created when no channel is configured."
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
