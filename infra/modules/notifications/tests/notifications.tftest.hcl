mock_provider "aws" {
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::123456789012:role/mock" }
  }
  mock_resource "aws_lambda_function" {
    defaults = { arn = "arn:aws:lambda:ap-northeast-1:123456789012:function:mock" }
  }
  mock_resource "aws_sqs_queue" {
    defaults = {
      arn = "arn:aws:sqs:ap-northeast-1:123456789012:mock"
      url = "https://sqs.ap-northeast-1.amazonaws.com/123456789012/mock"
    }
  }
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{}" }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "123456789012" }
  }
  mock_data "aws_region" {
    defaults = { region = "ap-northeast-1" }
  }
}

mock_provider "archive" {}

# Lambda bundles are build outputs; tests must not depend on them existing.
override_data {
  target = module.notifier.data.archive_file.this
  values = { output_path = "mock.zip", output_base64sha256 = "bW9jaw==" }
}

variables {
  name                = "job-scheduler-test"
  notifier_source_dir = "dist/notifier"
  console_url         = "https://jobs.example.com"
}

run "failed_messages_are_retried_then_kept" {
  command = apply

  assert {
    condition = jsondecode(aws_sqs_queue.notifications.redrive_policy) == {
      deadLetterTargetArn = aws_sqs_queue.dead_letter.arn
      maxReceiveCount     = 5
    }
    error_message = "Messages the notifier cannot deliver must end up in the dead-letter queue."
  }

  assert {
    condition     = aws_lambda_event_source_mapping.notifier.function_response_types == toset(["ReportBatchItemFailures"])
    error_message = "Only the failed messages of a batch may be delivered again."
  }

  assert {
    condition     = aws_sqs_queue.notifications.visibility_timeout_seconds > module.notifier.timeout
    error_message = "Messages must stay hidden longer than the notifier may take."
  }
}

run "notifier_reads_only_webhook_secrets" {
  command = apply

  assert {
    condition = [for s in jsondecode(output.notifier_policy_jsons[0]).Statement : s.Resource if s.Action == "secretsmanager:GetSecretValue"] == [
      "arn:aws:secretsmanager:ap-northeast-1:123456789012:secret:job-scheduler/*",
    ]
    error_message = "The notifier may only read the secrets config apply accepts."
  }

  assert {
    condition = jsondecode(output.send_policy_json).Statement == [
      { Effect = "Allow", Action = "sqs:SendMessage", Resource = aws_sqs_queue.notifications.arn },
    ]
    error_message = "Producers may only send to the notification queue."
  }

  assert {
    condition     = output.environment == { NOTIFICATION_QUEUE_URL = aws_sqs_queue.notifications.url, CONSOLE_URL = "https://jobs.example.com" }
    error_message = "Producers must be pointed at the queue and the console."
  }
}
