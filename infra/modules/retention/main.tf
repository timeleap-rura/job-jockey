# The retention Lambda (docs/design.md §2.8): runs daily, deletes old Idempotency-Keys, and archives
# executions and pipeline runs that finished long ago to the archive bucket before deleting them.
terraform {
  required_providers {
    aws = { source = "hashicorp/aws", version = "~> 6.0" }
  }
}

variable "name" {
  type = string
}

variable "source_dir" {
  type = string
}

variable "environment" {
  description = "Database settings (outputs of the database module)."
  type        = map(string)
}

variable "data_api_policy_json" {
  type = string
}

variable "execution_retention_days" {
  description = "Executions and pipeline runs that finished longer ago than this are moved to the archive bucket."
  type        = number
  default     = 180
}

variable "idempotency_key_retention_days" {
  type    = number
  default = 7
}

variable "archive_expiration_days" {
  description = "Archived objects are deleted this long after they were written. Kept forever when null."
  type        = number
  default     = null
}

variable "schedule" {
  description = "When retention runs (03:00 JST by default)."
  type        = string
  default     = "cron(0 18 * * ? *)"
}

resource "aws_s3_bucket" "archive" {
  bucket_prefix = "${var.name}-archive-"
}

resource "aws_s3_bucket_public_access_block" "archive" {
  bucket                  = aws_s3_bucket.archive.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "archive" {
  bucket = aws_s3_bucket.archive.id
  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

# Archived rows are rarely read: Glacier Instant Retrieval keeps them readable at once.
resource "aws_s3_bucket_lifecycle_configuration" "archive" {
  bucket = aws_s3_bucket.archive.id

  rule {
    id     = "archive"
    status = "Enabled"
    filter {}

    transition {
      days          = 30
      storage_class = "GLACIER_IR"
    }

    dynamic "expiration" {
      for_each = var.archive_expiration_days == null ? [] : [var.archive_expiration_days]
      content {
        days = expiration.value
      }
    }
  }
}

data "aws_iam_policy_document" "write_archive" {
  statement {
    actions   = ["s3:PutObject"]
    resources = ["${aws_s3_bucket.archive.arn}/*"]
  }
}

module "function" {
  source     = "../lambda_function"
  name       = "${var.name}-retention"
  source_dir = var.source_dir
  environment = merge(var.environment, {
    ARCHIVE_BUCKET                 = aws_s3_bucket.archive.bucket
    EXECUTION_RETENTION_DAYS       = tostring(var.execution_retention_days)
    IDEMPOTENCY_KEY_RETENTION_DAYS = tostring(var.idempotency_key_retention_days)
  })
  policy_jsons = [var.data_api_policy_json, data.aws_iam_policy_document.write_archive.json]
  # It stops starting batches a minute before this; a backlog is worked off over several days.
  timeout = 900
}

resource "aws_cloudwatch_event_rule" "retention" {
  name                = "${var.name}-retention"
  schedule_expression = var.schedule
}

resource "aws_cloudwatch_event_target" "retention" {
  rule = aws_cloudwatch_event_rule.retention.name
  arn  = module.function.arn
}

resource "aws_lambda_permission" "retention" {
  statement_id  = "AllowEventBridge"
  action        = "lambda:InvokeFunction"
  function_name = module.function.function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.retention.arn
}

output "function_name" {
  value = module.function.function_name
}

output "archive_bucket" {
  value = aws_s3_bucket.archive.bucket
}
