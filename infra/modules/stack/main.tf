terraform {
  required_providers {
    aws = {
      source                = "hashicorp/aws"
      version               = "~> 6.0"
      configuration_aliases = [aws.us_east_1]
    }
  }
}

variable "permissions_boundary" {
  description = "Permissions boundary set on the IAM roles this module creates (output workload_boundary_arn of infra/bootstrap). None when null."
  type        = string
  default     = null
}

variable "env" {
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

variable "route53_zone_id" {
  description = "Hosted zone of domain_name; creates its record and, without acm_certificate_arn, its certificate (frontend module)."
  type        = string
  default     = null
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
    deletion_protection = bool
  })
}

variable "alarm_emails" {
  description = "Addresses that receive the system's CloudWatch alarms."
  type        = list(string)
  default     = []
}

variable "alarm_slack_channels" {
  description = "Slack channels that receive the alarms through Amazon Q Developer in chat applications (observability module)."
  type        = map(object({ team_id = string, channel_id = string }))
  default     = {}
}

variable "trace_url_template" {
  description = "The console links executions and pipeline runs to their trace here ({traceId} is replaced by the 32 hex digits, {xrayTraceId} by 1-xxxxxxxx-xxxx… for the X-Ray console). No links when null (docs/design.md §2.11)."
  type        = string
  default     = null
}

variable "execution_retention_days" {
  description = "Executions and pipeline runs that finished longer ago than this are moved from the database to the archive bucket."
  type        = number
  default     = 180
}

variable "archive_expiration_days" {
  description = "Archived executions and pipeline runs are deleted this long after they were archived. Kept forever when null."
  type        = number
  default     = null
}

locals {
  name      = "job-jockey-${var.env}"
  repo_root = "${path.module}/../../.."
}

module "database" {
  source              = "../database"
  name                = local.name
  deletion_protection = var.database.deletion_protection
}

locals {
  db_environment = {
    DSQL_ENDPOINT = module.database.endpoint
  }
}

module "api" {
  source     = "../api"
  name       = local.name
  source_dir = "${local.repo_root}/apps/api/dist/api"
  policy_jsons = [
    module.database.connect_policy_json,
    module.runner.execute_policy_json,
    module.runner.logs_policy_json,
    # Schedule activations update the schedule in Scheduler right away.
    module.scheduler.update_policy_json,
  ]
  environment = merge(local.db_environment, module.scheduler.environment, module.runner.environment, {
    COGNITO_USER_POOL_ID = module.auth.user_pool_id
    # Missing executions older than this are answered as archived (410).
    EXECUTION_RETENTION_DAYS = tostring(var.execution_retention_days)
  })

  permissions_boundary = var.permissions_boundary
}

module "frontend" {
  source = "../frontend"
  providers = {
    aws           = aws
    aws.us_east_1 = aws.us_east_1
  }
  name                    = local.name
  api_function_name       = module.api.function_name
  api_function_url_domain = module.api.function_url_domain
  allowed_cidrs           = var.allowed_cidrs
  domain_name             = var.domain_name
  acm_certificate_arn     = var.acm_certificate_arn
  route53_zone_id         = var.route53_zone_id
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

  permissions_boundary = var.permissions_boundary
}

module "migrate" {
  source       = "../lambda_function"
  name         = "${local.name}-migrate"
  source_dir   = "${local.repo_root}/apps/workers/dist/migrate"
  environment  = local.db_environment
  policy_jsons = [module.database.connect_policy_json]
  timeout      = 300

  permissions_boundary = var.permissions_boundary
}

module "scheduler" {
  source = "../scheduler"
  name   = local.name

  permissions_boundary = var.permissions_boundary
}

module "notifications" {
  source              = "../notifications"
  name                = local.name
  notifier_source_dir = "${local.repo_root}/apps/workers/dist/notifier"
  console_url         = module.frontend.origin

  permissions_boundary = var.permissions_boundary
}

module "runner" {
  source                      = "../runner"
  name                        = local.name
  runner_steps_source_dir     = "${local.repo_root}/apps/workers/dist/runner-steps"
  orchestrator_source_dir     = "${local.repo_root}/apps/workers/dist/orchestrator"
  pipeline_starter_source_dir = "${local.repo_root}/apps/workers/dist/pipeline-starter"
  environment                 = local.db_environment
  db_policy_jsons             = [module.database.connect_policy_json]

  notification_environment  = module.notifications.environment
  notification_policy_jsons = [module.notifications.send_policy_json]

  permissions_boundary = var.permissions_boundary
}

module "config_sync" {
  source                  = "../config_sync"
  name                    = local.name
  env                     = var.env
  config_apply_source_dir = "${local.repo_root}/apps/workers/dist/config-apply"
  reconciler_source_dir   = "${local.repo_root}/apps/workers/dist/reconciler"
  environment             = merge(local.db_environment, module.scheduler.environment)
  db_policy_json          = module.database.connect_policy_json
  sync_policy_json        = module.scheduler.sync_policy_json
  inspect_policy_json     = module.scheduler.inspect_policy_json
  retention_function_arn  = module.retention.function_arn

  executions_policy_json = module.runner.execute_policy_json

  notification_environment  = module.notifications.environment
  notification_policy_jsons = [module.notifications.send_policy_json]

  permissions_boundary = var.permissions_boundary
}

module "retention" {
  source                   = "../retention"
  name                     = local.name
  source_dir               = "${local.repo_root}/apps/workers/dist/retention"
  environment              = local.db_environment
  db_policy_json           = module.database.connect_policy_json
  execution_retention_days = var.execution_retention_days
  archive_expiration_days  = var.archive_expiration_days

  permissions_boundary = var.permissions_boundary
}

module "observability" {
  source = "../observability"
  name   = local.name
  function_names = merge(module.runner.function_names, {
    api          = module.api.function_name
    config_apply = module.config_sync.config_apply_function_name
    reconciler   = module.config_sync.reconciler_function_name
    notifier     = module.notifications.notifier_function_name
    retention    = module.retention.function_name
  })
  reconciler_function_name = module.config_sync.reconciler_function_name
  dead_letter_queues = {
    notifications = module.notifications.dead_letter_queue_name
    scheduler     = module.scheduler.dead_letter_queue_name
  }
  job_runner_arn          = module.runner.job_runner_arn
  api_function_name       = module.api.function_name
  dsql_cluster_identifier = module.database.cluster_identifier
  alarm_emails            = var.alarm_emails
  alarm_slack_channels    = var.alarm_slack_channels

  permissions_boundary = var.permissions_boundary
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
    traceUrlTemplate = var.trace_url_template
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

# config/ must have a job that runs it (`jojo init` writes one; docs/design.md §2.8).
output "retention_function_arn" {
  value = module.retention.function_arn
}

output "archive_bucket" {
  value = module.retention.archive_bucket
}

output "dashboard_name" {
  value = module.observability.dashboard_name
}
