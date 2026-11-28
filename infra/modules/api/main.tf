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

variable "source_dir" {
  type = string
}

variable "environment" {
  type = map(string)
}

variable "policy_jsons" {
  type    = list(string)
  default = []
}

module "function" {
  source       = "../lambda_function"
  name         = "${var.name}-api"
  source_dir   = var.source_dir
  environment  = var.environment
  policy_jsons = var.policy_jsons
  timeout      = 29
  memory_size  = 1024

  permissions_boundary = var.permissions_boundary
}

# Reached only through CloudFront: the URL accepts IAM-signed requests only, and only the
# distribution may sign them (its origin access control and Lambda permissions in the frontend
# module).
resource "aws_lambda_function_url" "this" {
  function_name      = module.function.function_name
  authorization_type = "AWS_IAM"
}

# e.g. "abcdefg.lambda-url.ap-northeast-1.on.aws", the CloudFront origin.
output "function_url_domain" {
  value = split("/", aws_lambda_function_url.this.function_url)[2]
}

output "function_name" {
  value = module.function.function_name
}

output "environment" {
  value = module.function.environment
}

output "policy_jsons" {
  value = module.function.policy_jsons
}
