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
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{}" }
  }
}

mock_provider "archive" {}

# Lambda bundles are build outputs; tests must not depend on them existing.
override_data {
  target = module.config_apply.data.archive_file.this
  values = { output_path = "mock.zip", output_base64sha256 = "bW9jaw==" }
}

# Lambda bundles are build outputs; tests must not depend on them existing.
override_data {
  target = module.config_plan.data.archive_file.this
  values = { output_path = "mock.zip", output_base64sha256 = "bW9jaw==" }
}

# Lambda bundles are build outputs; tests must not depend on them existing.
override_data {
  target = module.reconciler.data.archive_file.this
  values = { output_path = "mock.zip", output_base64sha256 = "bW9jaw==" }
}

variables {
  name                    = "job-jockey-test"
  env                     = "test"
  config_apply_source_dir = "dist/config-apply"
  reconciler_source_dir   = "dist/reconciler"
  environment             = { DATABASE_URL = "postgres://test", SCHEDULE_GROUP = "job-jockey-test" }
  db_policy_json          = "{\"Statement\":\"db\"}"
  sync_policy_json        = "{\"Statement\":\"sync\"}"
  inspect_policy_json     = "{\"Statement\":\"inspect\"}"

  executions_policy_json = "{\"Statement\":\"executions\"}"
  retention_function_arn = "arn:aws:lambda:ap-northeast-1:123456789012:function:job-jockey-test-retention"
}

run "config_plan_cannot_apply_or_write_schedules" {
  command = apply

  assert {
    condition     = module.config_plan.environment.CONFIG_APPLY_MODE == "plan"
    error_message = "config-plan must refuse to apply."
  }

  assert {
    condition     = toset(module.config_plan.policy_jsons) == toset([var.db_policy_json, var.inspect_policy_json])
    error_message = "config-plan must not be able to write schedules."
  }
}

run "config_apply_and_reconciler_can_sync" {
  command = apply

  assert {
    condition = (
      !can(module.config_apply.environment.CONFIG_APPLY_MODE) &&
      toset(module.config_apply.policy_jsons) == toset([var.db_policy_json, var.inspect_policy_json, var.sync_policy_json])
    )
    error_message = "config-apply must apply, check job targets and write schedules."
  }

  assert {
    condition     = toset(module.reconciler.policy_jsons) == toset([var.db_policy_json, var.sync_policy_json, var.executions_policy_json])
    error_message = "The reconciler only needs the database, the schedules and to describe executions."
  }

  assert {
    condition = alltrue([
      for f in [module.config_apply, module.config_plan, module.reconciler] :
      f.environment.ENV_NAME == "test" && f.environment.DATABASE_URL == "postgres://test" && f.environment.SCHEDULE_GROUP == "job-jockey-test"
    ])
    error_message = "Every function must get the environment name and the given settings."
  }

  assert {
    condition = alltrue([
      for f in [module.config_apply, module.config_plan] :
      f.environment.RETENTION_FUNCTION_ARN == var.retention_function_arn
    ])
    error_message = "config-apply and config-plan check that a job runs retention, so they must know the function."
  }
}

run "reconciler_runs_periodically_outside_the_managed_group" {
  command = apply

  assert {
    condition = (
      aws_cloudwatch_event_rule.reconcile.schedule_expression == "rate(10 minutes)" &&
      aws_cloudwatch_event_target.reconcile.arn == module.reconciler.arn &&
      aws_lambda_permission.reconcile.source_arn == aws_cloudwatch_event_rule.reconcile.arn
    )
    error_message = "The reconciler must be triggered by its EventBridge rule."
  }
}
