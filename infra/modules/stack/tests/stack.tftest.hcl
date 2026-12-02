# Applies the whole stack against mocked providers (no AWS credentials needed) to check that the
# modules wire together. Module-level properties are tested in each module's tests/ directory.

mock_provider "aws" {
  # The AWS provider validates ARN syntax even for mocked values.
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::000000000000:role/mock" }
  }
  mock_resource "aws_lambda_function" {
    defaults = { arn = "arn:aws:lambda:ap-northeast-1:000000000000:function:mock" }
  }
  mock_resource "aws_cloudfront_function" {
    defaults = { arn = "arn:aws:cloudfront::000000000000:function/mock" }
  }
  mock_resource "aws_s3_bucket" {
    defaults = { arn = "arn:aws:s3:::mock" }
  }
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{}" }
  }
  mock_resource "aws_lambda_function_url" {
    defaults = { function_url = "https://mock.lambda-url.ap-northeast-1.on.aws/" }
  }
  mock_data "aws_region" {
    defaults = { region = "ap-northeast-1" }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "000000000000" }
  }
  mock_resource "aws_sns_topic" {
    defaults = { arn = "arn:aws:sns:ap-northeast-1:000000000000:mock" }
  }
  mock_resource "aws_sqs_queue" {
    defaults = { arn = "arn:aws:sqs:ap-northeast-1:000000000000:mock" }
  }
  mock_resource "aws_cloudwatch_event_rule" {
    defaults = { arn = "arn:aws:events:ap-northeast-1:000000000000:rule/mock" }
  }
  mock_resource "aws_dsql_cluster" {
    defaults = {
      arn        = "arn:aws:dsql:ap-northeast-1:000000000000:cluster/abcdefghijklmnopqrstuvwxyz"
      identifier = "abcdefghijklmnopqrstuvwxyz"
    }
  }
  mock_resource "aws_cloudfront_distribution" {
    defaults = { domain_name = "d111111abcdef8.cloudfront.net", arn = "arn:aws:cloudfront::000000000000:distribution/MOCK" }
  }
  mock_resource "aws_cognito_user_pool" {
    defaults = { id = "ap-northeast-1_test", arn = "arn:aws:cognito-idp:ap-northeast-1:000000000000:userpool/ap-northeast-1_test" }
  }
  mock_resource "aws_cognito_user_pool_domain" {
    defaults = { domain = "job-jockey-test" }
  }
  mock_resource "aws_cognito_resource_server" {
    defaults = { identifier = "job-jockey" }
  }
  mock_resource "aws_sfn_state_machine" {
    defaults = { arn = "arn:aws:states:ap-northeast-1:000000000000:stateMachine:job-jockey-test-job-runner" }
  }
}

mock_provider "aws" {
  alias = "us_east_1"
  mock_resource "aws_wafv2_ip_set" {
    defaults = { arn = "arn:aws:wafv2:us-east-1:000000000000:global/ipset/mock/0" }
  }
  mock_resource "aws_wafv2_web_acl" {
    defaults = { arn = "arn:aws:wafv2:us-east-1:000000000000:global/webacl/mock/0" }
  }
}

mock_provider "archive" {}

# Lambda bundles are build outputs; tests must not depend on them existing.
override_data {
  target = module.api.module.function.data.archive_file.this
  values = { output_path = "mock.zip", output_base64sha256 = "bW9jaw==" }
}

# Lambda bundles are build outputs; tests must not depend on them existing.
override_data {
  target = module.auth.module.pre_token_generation.data.archive_file.this
  values = { output_path = "mock.zip", output_base64sha256 = "bW9jaw==" }
}

# Lambda bundles are build outputs; tests must not depend on them existing.
override_data {
  target = module.migrate.data.archive_file.this
  values = { output_path = "mock.zip", output_base64sha256 = "bW9jaw==" }
}

# Lambda bundles are build outputs; tests must not depend on them existing.
override_data {
  target = module.config_sync.module.config_apply.data.archive_file.this
  values = { output_path = "mock.zip", output_base64sha256 = "bW9jaw==" }
}

# Lambda bundles are build outputs; tests must not depend on them existing.
override_data {
  target = module.config_sync.module.config_plan.data.archive_file.this
  values = { output_path = "mock.zip", output_base64sha256 = "bW9jaw==" }
}

# Lambda bundles are build outputs; tests must not depend on them existing.
override_data {
  target = module.config_sync.module.reconciler.data.archive_file.this
  values = { output_path = "mock.zip", output_base64sha256 = "bW9jaw==" }
}

# Lambda bundles are build outputs; tests must not depend on them existing.
override_data {
  target = module.runner.module.runner_steps.data.archive_file.this
  values = { output_path = "mock.zip", output_base64sha256 = "bW9jaw==" }
}

# Lambda bundles are build outputs; tests must not depend on them existing.
override_data {
  target = module.runner.module.orchestrator.data.archive_file.this
  values = { output_path = "mock.zip", output_base64sha256 = "bW9jaw==" }
}

# Lambda bundles are build outputs; tests must not depend on them existing.
override_data {
  target = module.runner.module.pipeline_starter.data.archive_file.this
  values = { output_path = "mock.zip", output_base64sha256 = "bW9jaw==" }
}

# Lambda bundles are build outputs; tests must not depend on them existing.
override_data {
  target = module.notifications.module.notifier.data.archive_file.this
  values = { output_path = "mock.zip", output_base64sha256 = "bW9jaw==" }
}

# Lambda bundles are build outputs; tests must not depend on them existing.
override_data {
  target = module.retention.module.function.data.archive_file.this
  values = { output_path = "mock.zip", output_base64sha256 = "bW9jaw==" }
}

variables {
  env                   = "test"
  allowed_cidrs         = ["192.0.2.10/32"]
  cognito_domain_prefix = "job-jockey-test"
  role_group_mapping    = { operator = ["job-operators"] }
  database = {
    deletion_protection = false
  }
}

run "console_config_points_at_this_stack" {
  command = apply

  assert {
    condition     = output.console_url == "https://d111111abcdef8.cloudfront.net"
    error_message = "Without a custom domain the console is served from the CloudFront domain."
  }

  assert {
    condition = jsondecode(aws_s3_object.console_config.content) == {
      authority        = "https://cognito-idp.ap-northeast-1.amazonaws.com/ap-northeast-1_test"
      clientId         = module.auth.spa_client_id
      cognitoDomain    = "https://job-jockey-test.auth.ap-northeast-1.amazoncognito.com"
      identityProvider = null
      traceUrlTemplate = null
    }
    error_message = "config.json must describe this stack's user pool."
  }

  assert {
    condition     = aws_s3_object.console_config.cache_control == "no-cache"
    error_message = "config.json must not be cached."
  }

  assert {
    condition = (
      output.config_apply_function_name == "job-jockey-test-config-apply" &&
      output.config_plan_function_name == "job-jockey-test-config-plan"
    )
    error_message = "jojo derives these function names from the environment name."
  }
}

run "schedules_and_the_api_reach_the_job_runner" {
  command = apply

  assert {
    # The scheduler module derives the ARN from the name (the state machine may not exist yet).
    condition     = endswith(module.scheduler.environment.JOB_RUNNER_ARN, ":stateMachine:${module.runner.job_runner_name}")
    error_message = "Schedules must target the job-runner state machine the runner module creates."
  }

  assert {
    condition     = module.api.environment.JOB_RUNNER_ARN == module.runner.job_runner_arn
    error_message = "The API must start runs on the job-runner state machine."
  }

  assert {
    condition = alltrue([
      for p in [module.runner.execute_policy_json, module.runner.logs_policy_json] : contains(module.api.policy_jsons, p)
    ])
    error_message = "The API must be allowed to start, stop and describe runs, and to read job logs."
  }

  assert {
    condition = (
      contains(module.api.policy_jsons, module.scheduler.update_policy_json) &&
      module.api.environment.SCHEDULE_GROUP == module.scheduler.environment.SCHEDULE_GROUP &&
      module.api.environment.SCHEDULER_ROLE_ARN == module.scheduler.environment.SCHEDULER_ROLE_ARN
    )
    error_message = "The API must be able to update the schedules it activates, as config apply made them."
  }

  assert {
    condition     = contains(module.config_sync.reconciler_policy_jsons, module.runner.execute_policy_json)
    error_message = "The reconciler must be allowed to start, stop and describe job-runner executions."
  }

  assert {
    # Both derive the name; the scheduler module's must be the function the runner module creates.
    condition     = endswith(module.scheduler.environment.PIPELINE_STARTER_ARN, ":function:${module.runner.pipeline_starter_name}")
    error_message = "Pipeline schedules must invoke the pipeline-starter the runner module creates."
  }
}

run "custom_domain_is_used_as_console_origin" {
  command = apply

  variables {
    domain_name         = "jobs.example.com"
    acm_certificate_arn = "arn:aws:acm:us-east-1:000000000000:certificate/test"
  }

  assert {
    condition     = output.console_url == "https://jobs.example.com"
    error_message = "The custom domain must be the console origin."
  }
}

run "notifications_reach_slack_through_the_queue" {
  command = apply

  assert {
    condition = alltrue([
      for env in [module.runner.orchestrator_environment, module.config_sync.reconciler_environment] :
      env.NOTIFICATION_QUEUE_URL == module.notifications.environment.NOTIFICATION_QUEUE_URL && env.CONSOLE_URL == output.console_url
    ])
    error_message = "The orchestrator and the reconciler must queue notifications linking to this console."
  }

  assert {
    condition = alltrue([
      for jsons in [module.runner.orchestrator_policy_jsons, module.config_sync.reconciler_policy_jsons] :
      contains(jsons, module.notifications.send_policy_json)
    ])
    error_message = "The orchestrator and the reconciler must be allowed to queue notifications."
  }
}

run "the_system_is_alarmed" {
  command = apply

  assert {
    condition = toset(keys(module.observability.alarmed_functions)) == toset([
      "api", "config_apply", "reconciler", "notifier", "retention", "runner_steps", "orchestrator", "pipeline_starter",
    ])
    error_message = "Every Lambda of the system must have an error alarm."
  }

  assert {
    condition     = toset(values(module.observability.alarmed_dead_letter_queues)) == toset([module.notifications.dead_letter_queue_name, module.scheduler.dead_letter_queue_name])
    error_message = "Both dead-letter queues must have alarms."
  }
}

run "the_api_knows_what_retention_archived" {
  command = apply

  variables {
    execution_retention_days = 90
  }

  assert {
    condition     = module.api.environment.EXECUTION_RETENTION_DAYS == "90"
    error_message = "The API must answer executions older than the retention period as archived."
  }
}

run "the_lambdas_reach_the_dsql_cluster" {
  command = apply

  assert {
    condition = alltrue([
      for env in [module.api.environment, module.migrate.environment, module.runner.orchestrator_environment, module.config_sync.reconciler_environment] :
      env.DSQL_ENDPOINT == "abcdefghijklmnopqrstuvwxyz.dsql.ap-northeast-1.on.aws"
    ])
    error_message = "The Lambdas must connect to the stack's DSQL cluster."
  }

  assert {
    condition = alltrue([
      for jsons in [module.api.policy_jsons, module.migrate.policy_jsons, module.runner.orchestrator_policy_jsons, module.config_sync.reconciler_policy_jsons] :
      contains(jsons, module.database.connect_policy_json)
    ])
    error_message = "The Lambdas must be allowed to connect to the cluster."
  }
}

# The deploy role (infra/bootstrap) can only create roles that carry the workload boundary.
run "function_roles_carry_the_permissions_boundary" {
  command = plan

  module {
    source = "../lambda_function"
  }

  override_data {
    target = data.archive_file.this
    values = { output_path = "mock.zip", output_base64sha256 = "bW9jaw==" }
  }

  variables {
    name                 = "job-jockey-test-boundary"
    source_dir           = "."
    permissions_boundary = "arn:aws:iam::000000000000:policy/job-jockey/job-jockey-workload-boundary"
  }

  assert {
    condition     = aws_iam_role.this.permissions_boundary == var.permissions_boundary
    error_message = "Function roles must carry the permissions boundary."
  }
}
