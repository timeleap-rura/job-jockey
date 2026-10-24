terraform {
  required_providers {
    aws = {
      source                = "hashicorp/aws"
      version               = "~> 6.0"
      configuration_aliases = [aws.us_east_1]
    }
  }
}

variable "env" {
  type = string
}

variable "vpc_cidr_block" {
  type = string
}

variable "allowed_cidrs" {
  description = "Office and VPN egress CIDRs allowed to reach the console and API."
  type        = list(string)
}

variable "domain_name" {
  type    = string
  default = null
}

variable "acm_certificate_arn" {
  type    = string
  default = null
}

variable "extra_app_origins" {
  description = "Additional console origins allowed as OAuth callbacks, e.g. a local dev server."
  type        = list(string)
  default     = []
}

variable "cognito_domain_prefix" {
  type = string
}

variable "saml_metadata_xml" {
  type    = string
  default = null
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
    min_capacity        = number
    max_capacity        = number
    deletion_protection = bool
  })
}

locals {
  name      = "job-scheduler-${var.env}"
  repo_root = "${path.module}/../../.."
}

module "network" {
  source     = "../network"
  name       = local.name
  cidr_block = var.vpc_cidr_block
}

module "database" {
  source              = "../database"
  name                = local.name
  vpc_id              = module.network.vpc_id
  subnet_ids          = module.network.private_subnet_ids
  min_capacity        = var.database.min_capacity
  max_capacity        = var.database.max_capacity
  deletion_protection = var.database.deletion_protection
}

locals {
  db_environment = {
    DB_CLUSTER_ARN = module.database.cluster_arn
    DB_SECRET_ARN  = module.database.secret_arn
    DB_NAME        = module.database.database_name
  }
}

module "api" {
  source         = "../api"
  name           = local.name
  vpc_id         = module.network.vpc_id
  vpc_cidr_block = module.network.vpc_cidr_block
  subnet_ids     = module.network.private_subnet_ids
  source_dir     = "${local.repo_root}/apps/api/dist/api"
  policy_jsons = [
    module.database.data_api_policy_json,
    module.runner.execute_policy_json,
    module.runner.logs_policy_json,
  ]
  environment = merge(local.db_environment, module.runner.environment, {
    COGNITO_USER_POOL_ID = module.auth.user_pool_id
  })
}

module "frontend" {
  source = "../frontend"
  providers = {
    aws           = aws
    aws.us_east_1 = aws.us_east_1
  }
  name                = local.name
  api_alb_arn         = module.api.alb_arn
  api_alb_dns_name    = module.api.alb_dns_name
  allowed_cidrs       = var.allowed_cidrs
  domain_name         = var.domain_name
  acm_certificate_arn = var.acm_certificate_arn
}

module "auth" {
  source                          = "../auth"
  name                            = local.name
  domain_prefix                   = var.cognito_domain_prefix
  app_origins                     = concat([module.frontend.origin], var.extra_app_origins)
  saml_metadata_xml               = var.saml_metadata_xml
  role_group_mapping              = var.role_group_mapping
  m2m_clients                     = var.m2m_clients
  pre_token_generation_source_dir = "${local.repo_root}/apps/workers/dist/pre-token-generation"
  deletion_protection             = var.database.deletion_protection
}

module "migrate" {
  source       = "../lambda_function"
  name         = "${local.name}-migrate"
  source_dir   = "${local.repo_root}/apps/workers/dist/migrate"
  environment  = local.db_environment
  policy_jsons = [module.database.data_api_policy_json]
  timeout      = 300
}

module "scheduler" {
  source = "../scheduler"
  name   = local.name
}

module "runner" {
  source                      = "../runner"
  name                        = local.name
  runner_steps_source_dir     = "${local.repo_root}/apps/workers/dist/runner-steps"
  orchestrator_source_dir     = "${local.repo_root}/apps/workers/dist/orchestrator"
  pipeline_starter_source_dir = "${local.repo_root}/apps/workers/dist/pipeline-starter"
  environment                 = local.db_environment
  db_policy_jsons             = [module.database.data_api_policy_json]
}

module "config_sync" {
  source                  = "../config_sync"
  name                    = local.name
  env                     = var.env
  config_apply_source_dir = "${local.repo_root}/apps/workers/dist/config-apply"
  reconciler_source_dir   = "${local.repo_root}/apps/workers/dist/reconciler"
  environment             = merge(local.db_environment, module.scheduler.environment)
  data_api_policy_json    = module.database.data_api_policy_json
  sync_policy_json        = module.scheduler.sync_policy_json
  inspect_policy_json     = module.scheduler.inspect_policy_json

  executions_policy_json = module.runner.execute_policy_json
}

# Runtime config for the console. CI must exclude this key when syncing the build to the bucket.
resource "aws_s3_object" "console_config" {
  bucket        = module.frontend.bucket_name
  key           = "config.json"
  content_type  = "application/json"
  cache_control = "no-cache"
  content = jsonencode({
    authority        = module.auth.issuer
    clientId         = module.auth.spa_client_id
    cognitoDomain    = module.auth.domain_url
    identityProvider = module.auth.identity_provider
  })
}

output "console_url" {
  value = module.frontend.origin
}

output "console_bucket" {
  value = module.frontend.bucket_name
}

output "distribution_id" {
  value = module.frontend.distribution_id
}

output "migrate_function_name" {
  value = module.migrate.function_name
}

output "config_apply_function_name" {
  value = module.config_sync.config_apply_function_name
}

output "config_plan_function_name" {
  value = module.config_sync.config_plan_function_name
}

output "saml_sp_settings" {
  value = module.auth.saml_sp_settings
}

output "m2m_clients" {
  value     = module.auth.m2m_clients
  sensitive = true
}
