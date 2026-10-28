mock_provider "aws" {
  # The AWS provider validates ARN syntax even for mocked values.
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::123456789012:role/mock" }
  }
  mock_resource "aws_lambda_function" {
    defaults = { arn = "arn:aws:lambda:ap-northeast-1:123456789012:function:mock" }
  }
  mock_resource "aws_cloudwatch_event_rule" {
    defaults = { arn = "arn:aws:events:ap-northeast-1:123456789012:rule/mock" }
  }
  mock_resource "aws_s3_bucket" {
    defaults = { arn = "arn:aws:s3:::job-jockey-test-archive-mock", bucket = "job-jockey-test-archive-mock" }
  }
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{}" }
  }
}

mock_provider "archive" {}

# Lambda bundles are build outputs; tests must not depend on them existing.
override_data {
  target = module.function.data.archive_file.this
  values = { output_path = "mock.zip", output_base64sha256 = "bW9jaw==" }
}

variables {
  name                 = "job-jockey-test"
  source_dir           = "dist/retention"
  environment          = { DATABASE_URL = "postgres://test" }
  data_api_policy_json = "{\"Statement\":\"data-api\"}"
}

run "retention_writes_to_its_archive_bucket" {
  command = apply

  assert {
    condition = (
      module.function.environment.ARCHIVE_BUCKET == "job-jockey-test-archive-mock" &&
      module.function.environment.EXECUTION_RETENTION_DAYS == "180" &&
      module.function.environment.IDEMPOTENCY_KEY_RETENTION_DAYS == "7" &&
      module.function.environment.DATABASE_URL == "postgres://test"
    )
    error_message = "The function must get the bucket, the retention periods and the database."
  }

  assert {
    condition     = contains(module.function.policy_jsons, var.data_api_policy_json) && length(module.function.policy_jsons) == 2
    error_message = "The function only needs the database and to write archived objects."
  }

  assert {
    condition     = module.function.timeout == 900
    error_message = "The function stops a minute before its timeout, so it must have the Lambda maximum."
  }
}

run "the_archive_is_private_and_kept_unless_told_otherwise" {
  command = apply

  assert {
    condition = (
      aws_s3_bucket_public_access_block.archive.block_public_policy &&
      aws_s3_bucket_public_access_block.archive.restrict_public_buckets
    )
    error_message = "Archived executions must not be public."
  }

  assert {
    condition     = length(aws_s3_bucket_lifecycle_configuration.archive.rule[0].expiration) == 0
    error_message = "Archived objects are kept forever by default."
  }
}

run "archived_objects_can_expire" {
  command = apply

  variables {
    archive_expiration_days = 1825
  }

  assert {
    condition     = aws_s3_bucket_lifecycle_configuration.archive.rule[0].expiration[0].days == 1825
    error_message = "archive_expiration_days must expire archived objects."
  }
}

run "retention_runs_daily" {
  command = apply

  assert {
    condition = (
      aws_cloudwatch_event_rule.retention.schedule_expression == "cron(0 18 * * ? *)" &&
      aws_cloudwatch_event_target.retention.arn == module.function.arn &&
      aws_lambda_permission.retention.source_arn == aws_cloudwatch_event_rule.retention.arn
    )
    error_message = "Retention must be triggered by its EventBridge rule."
  }
}
