# The root module of a deployed environment (dev / stg / prd). The environments live in a separate
# deployment repository that holds this repository as a submodule: copy this directory there as
# infra/envs/<env>, point the module source below at the submodule, and fill terraform.tfvars from
# terraform.tfvars.example. Kept here so that CI validates the stack with a real root.
terraform {
  required_version = ">= 1.10"

  required_providers {
    aws     = { source = "hashicorp/aws", version = "~> 6.0" }
    archive = { source = "hashicorp/archive", version = "~> 2.7" }
  }

  # region, bucket and key (job-jockey/<env>/terraform.tfstate) are passed with -backend-config by
  # the deploy workflow of the deployment repository, so environments can share an account's bucket.
  backend "s3" {
    use_lockfile = true
  }
}

variable "env" {
  type = string
}

# The region of the stack; the same as the region infra/bootstrap was applied with. CloudFront's WAF
# and certificate are in us-east-1 regardless.
variable "region" {
  type    = string
  default = "ap-northeast-1"
}

variable "aws_account_id" {
  type = string
}

variable "allowed_cidrs" {
  type = list(string)
}

variable "domain_name" {
  type    = string
  default = null
}

variable "acm_certificate_arn" {
  type    = string
  default = null
}

variable "route53_zone_id" {
  type    = string
  default = null
}

variable "extra_app_origins" {
  type    = list(string)
  default = []
}

variable "cognito_domain_prefix" {
  type = string
}

variable "saml_metadata_file" {
  description = "Path (relative to this directory) to the Google Workspace SAML IdP metadata XML."
  type        = string
  default     = null
}

variable "role_group_mapping" {
  type = map(list(string))
}

variable "m2m_clients" {
  type    = map(list(string))
  default = {}
}

variable "database" {
  type = object({
    deletion_protection = bool
  })
}

variable "alarm_emails" {
  type    = list(string)
  default = []
}

variable "alarm_slack_channels" {
  type    = map(object({ team_id = string, channel_id = string }))
  default = {}
}

locals {
  default_tags = { Project = "job-jockey", Env = var.env, ManagedBy = "terraform" }
}

provider "aws" {
  region              = var.region
  allowed_account_ids = [var.aws_account_id]
  default_tags {
    tags = local.default_tags
  }
}

# WAF for CloudFront (and its ACM certificate) must live in us-east-1.
provider "aws" {
  alias               = "us_east_1"
  region              = "us-east-1"
  allowed_account_ids = [var.aws_account_id]
  default_tags {
    tags = local.default_tags
  }
}

module "stack" {
  # In the deployment repository: "../../../job-jockey/infra/modules/stack".
  source = "../../modules/stack"
  providers = {
    aws           = aws
    aws.us_east_1 = aws.us_east_1
  }

  env                   = var.env
  allowed_cidrs         = var.allowed_cidrs
  domain_name           = var.domain_name
  acm_certificate_arn   = var.acm_certificate_arn
  route53_zone_id       = var.route53_zone_id
  extra_app_origins     = var.extra_app_origins
  cognito_domain_prefix = var.cognito_domain_prefix
  saml_metadata_xml     = var.saml_metadata_file == null ? null : file("${path.module}/${var.saml_metadata_file}")
  role_group_mapping    = var.role_group_mapping
  m2m_clients           = var.m2m_clients
  database              = var.database
  alarm_emails          = var.alarm_emails
  alarm_slack_channels  = var.alarm_slack_channels

  # Created by infra/bootstrap (output workload_boundary_arn); the deploy role cannot create IAM
  # roles without it.
  permissions_boundary = "arn:aws:iam::${var.aws_account_id}:policy/job-jockey/job-jockey-workload-boundary"
}

output "console_url" {
  value = module.stack.console_url
}

output "console_bucket" {
  value = module.stack.console_bucket
}

output "distribution_id" {
  value = module.stack.distribution_id
}

output "migrate_function_name" {
  value = module.stack.migrate_function_name
}

output "config_apply_function_name" {
  value = module.stack.config_apply_function_name
}

output "retention_function_arn" {
  value = module.stack.retention_function_arn
}

output "saml_sp_settings" {
  value = module.stack.saml_sp_settings
}

output "m2m_clients" {
  value     = module.stack.m2m_clients
  sensitive = true
}
