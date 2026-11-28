# The Lambdas that keep EventBridge Scheduler in sync with config/ (docs/design.md §4): config-apply
# (CI applies config/), config-plan (PRs preview changes) and reconciler (periodic repair of
# schedules, and of executions whose final status was missed).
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

variable "env" {
  type = string
}

variable "config_apply_source_dir" {
  type = string
}

variable "reconciler_source_dir" {
  type = string
}

variable "environment" {
  description = "Database and scheduler settings (outputs of the database and scheduler modules)."
  type        = map(string)
}

variable "db_policy_json" {
  type = string
}

variable "sync_policy_json" {
  type = string
}

variable "inspect_policy_json" {
  type = string
}

variable "executions_policy_json" {
  description = "Lets the reconciler start, stop and describe job-runner executions (the runner module's execute_policy_json)."
  type        = string
}

variable "notification_environment" {
  description = "Lets the reconciler queue notifications (the notifications module's environment)."
  type        = map(string)
  default     = {}
}

variable "notification_policy_jsons" {
  type    = list(string)
  default = []
}

variable "retention_function_arn" {
  description = "config-apply and config-plan refuse a config without a job that runs it (docs/design.md §2.8)."
  type        = string
}

variable "reconcile_schedule" {
  type    = string
  default = "rate(10 minutes)"
}

locals {
  environment        = merge(var.environment, { ENV_NAME = var.env })
  config_environment = merge(local.environment, { RETENTION_FUNCTION_ARN = var.retention_function_arn })
}

module "config_apply" {
  source       = "../lambda_function"
  name         = "${var.name}-config-apply"
  source_dir   = var.config_apply_source_dir
  environment  = local.config_environment
  policy_jsons = [var.db_policy_json, var.inspect_policy_json, var.sync_policy_json]
  timeout      = 300

  permissions_boundary = var.permissions_boundary
}

# Same code, but it refuses to apply and cannot write schedules. PR workflows may only invoke this one.
module "config_plan" {
  source       = "../lambda_function"
  name         = "${var.name}-config-plan"
  source_dir   = var.config_apply_source_dir
  environment  = merge(local.config_environment, { CONFIG_APPLY_MODE = "plan" })
  policy_jsons = [var.db_policy_json, var.inspect_policy_json]
  timeout      = 300

  permissions_boundary = var.permissions_boundary
}

module "reconciler" {
  source       = "../lambda_function"
  name         = "${var.name}-reconciler"
  source_dir   = var.reconciler_source_dir
  environment  = merge(local.environment, var.notification_environment)
  policy_jsons = concat([var.db_policy_json, var.sync_policy_json, var.executions_policy_json], var.notification_policy_jsons)
  timeout      = 300

  permissions_boundary = var.permissions_boundary
}

# An EventBridge rule rather than a schedule, so that it is not in the group the sync owns.
resource "aws_cloudwatch_event_rule" "reconcile" {
  name                = "${var.name}-reconcile"
  schedule_expression = var.reconcile_schedule
}

resource "aws_cloudwatch_event_target" "reconcile" {
  rule = aws_cloudwatch_event_rule.reconcile.name
  arn  = module.reconciler.arn
}

resource "aws_lambda_permission" "reconcile" {
  statement_id  = "AllowEventBridge"
  action        = "lambda:InvokeFunction"
  function_name = module.reconciler.function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.reconcile.arn
}

output "config_apply_function_name" {
  value = module.config_apply.function_name
}

output "config_plan_function_name" {
  value = module.config_plan.function_name
}

output "reconciler_policy_jsons" {
  value = module.reconciler.policy_jsons
}

output "reconciler_environment" {
  value = module.reconciler.environment
}

output "reconciler_function_name" {
  value = module.reconciler.function_name
}
