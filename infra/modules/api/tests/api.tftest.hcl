mock_provider "aws" {
  # The AWS provider validates ARN syntax even for mocked values.
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::000000000000:role/mock" }
  }
  mock_resource "aws_lambda_function" {
    defaults = { arn = "arn:aws:lambda:ap-northeast-1:000000000000:function:mock" }
  }
  mock_resource "aws_lambda_function_url" {
    defaults = { function_url = "https://abcdefg.lambda-url.ap-northeast-1.on.aws/" }
  }
  mock_resource "aws_s3_bucket" {
    defaults = { arn = "arn:aws:s3:::mock" }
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
  name        = "job-jockey-test"
  source_dir  = "dist/api"
  environment = { COGNITO_USER_POOL_ID = "ap-northeast-1_test" }
}

run "function_url_only_takes_signed_requests" {
  command = apply

  assert {
    condition     = aws_lambda_function_url.this.authorization_type == "AWS_IAM"
    error_message = "The function URL must require IAM-signed requests (CloudFront's origin access control)."
  }

  assert {
    condition     = output.function_url_domain == "abcdefg.lambda-url.ap-northeast-1.on.aws"
    error_message = "The origin domain must be the function URL's host."
  }
}
