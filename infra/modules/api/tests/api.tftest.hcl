mock_provider "aws" {
  # The AWS provider validates ARN syntax even for mocked values.
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::000000000000:role/mock" }
  }
  mock_resource "aws_lambda_function" {
    defaults = { arn = "arn:aws:lambda:ap-northeast-1:000000000000:function:mock" }
  }
  mock_resource "aws_lb" {
    defaults = { arn = "arn:aws:elasticloadbalancing:ap-northeast-1:000000000000:loadbalancer/app/mock/0" }
  }
  mock_resource "aws_lb_target_group" {
    defaults = { arn = "arn:aws:elasticloadbalancing:ap-northeast-1:000000000000:targetgroup/mock/0" }
  }
  mock_resource "aws_lb_listener" {
    defaults = { arn = "arn:aws:elasticloadbalancing:ap-northeast-1:000000000000:listener/app/mock/0/0" }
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
  name           = "job-scheduler-test"
  vpc_id         = "vpc-0123456789abcdef0"
  vpc_cidr_block = "10.40.0.0/16"
  subnet_ids     = ["subnet-a", "subnet-c"]
  source_dir     = "dist/api"
  environment    = { COGNITO_USER_POOL_ID = "ap-northeast-1_test" }
}

run "alb_is_internal_and_only_reachable_from_the_vpc" {
  command = plan

  assert {
    condition     = aws_lb.this.internal
    error_message = "The API ALB must be internal."
  }

  assert {
    condition = (
      length(aws_security_group.alb.ingress) == 1 &&
      one(aws_security_group.alb.ingress).cidr_blocks == tolist(["10.40.0.0/16"]) &&
      one(aws_security_group.alb.ingress).from_port == 80 &&
      one(aws_security_group.alb.ingress).to_port == 80
    )
    error_message = "The API ALB must only accept HTTP from inside the VPC."
  }

  assert {
    condition     = aws_lb.this.drop_invalid_header_fields
    error_message = "The ALB must drop invalid header fields."
  }
}

run "only_api_paths_reach_the_lambda" {
  command = plan

  assert {
    condition     = aws_lb_listener.http.default_action[0].type == "fixed-response"
    error_message = "Requests outside /api/* must not reach the Lambda."
  }

  assert {
    condition     = one(one(aws_lb_listener_rule.api.condition).path_pattern).values == toset(["/api/*"])
    error_message = "Only /api/* may be forwarded to the Lambda."
  }

  assert {
    condition     = aws_lb_target_group.this.health_check[0].path == "/api/v1/health"
    error_message = "The health check must hit the public health endpoint."
  }
}
