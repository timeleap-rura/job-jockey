# Job and pipeline execution (docs/design.md §2.3, §2.5): the job-runner state machine, the Lambda
# steps it calls, the orchestrator that records final statuses from its Execution Status Change
# events and starts downstream pipeline nodes, and the pipeline-starter that EventBridge Scheduler
# invokes for pipeline schedules. Also applied to MiniStack for local development (infra/envs/local).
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

variable "runner_steps_source_dir" {
  type = string
}

variable "orchestrator_source_dir" {
  type = string
}

variable "pipeline_starter_source_dir" {
  type = string
}

variable "environment" {
  description = "Database settings for the Lambdas (DSQL_ENDPOINT, or DATABASE_URL locally)."
  type        = map(string)
}

variable "telemetry_environment" {
  description = "Where the Lambdas send their spans (OTEL_* variables, docs/design.md §2.11). None when empty."
  type        = map(string)
  default     = {}
}

variable "notification_environment" {
  description = "Lets the orchestrator queue notifications (the notifications module's environment)."
  type        = map(string)
  default     = {}
}

variable "notification_policy_jsons" {
  type    = list(string)
  default = []
}

variable "db_policy_jsons" {
  description = "Policies the Lambdas need to reach the database (connecting to the DSQL cluster; none locally)."
  type        = list(string)
  default     = []
}

data "aws_caller_identity" "current" {}
data "aws_region" "current" {}

locals {
  account_id = data.aws_caller_identity.current.account_id
  region     = data.aws_region.current.region
  # The scheduler module targets this name (its job_runner_arn).
  state_machine_name = "${var.name}-job-runner"
  # Known before the state machine exists, so the Lambdas it calls can start it too.
  state_machine_arn = "arn:aws:states:${local.region}:${local.account_id}:stateMachine:${local.state_machine_name}"
  executions_arn    = "arn:aws:states:${local.region}:${local.account_id}:execution:${local.state_machine_name}:*"
  managed_tag       = { "aws:ResourceTag/job-jockey:managed" = "true" }

  # Starting pipeline nodes: each is a job-runner execution, checked for before it is started.
  start_nodes_policy_json = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = "states:StartExecution", Resource = local.state_machine_arn },
      { Effect = "Allow", Action = "states:DescribeExecution", Resource = local.executions_arn },
    ]
  })
  environment          = merge(var.environment, var.telemetry_environment)
  pipeline_environment = merge(local.environment, { JOB_RUNNER_ARN = local.state_machine_arn })
}

module "runner_steps" {
  source       = "../lambda_function"
  name         = "${var.name}-runner-steps"
  source_dir   = var.runner_steps_source_dir
  environment  = local.environment
  policy_jsons = var.db_policy_jsons
  timeout      = 60

  permissions_boundary = var.permissions_boundary
}

module "orchestrator" {
  source       = "../lambda_function"
  name         = "${var.name}-orchestrator"
  source_dir   = var.orchestrator_source_dir
  environment  = merge(local.pipeline_environment, var.notification_environment)
  policy_jsons = concat(var.db_policy_jsons, [local.start_nodes_policy_json], var.notification_policy_jsons)
  timeout      = 60

  permissions_boundary = var.permissions_boundary
}

# The scheduler module targets this name (its pipeline_starter_arn).
module "pipeline_starter" {
  source       = "../lambda_function"
  name         = "${var.name}-pipeline-starter"
  source_dir   = var.pipeline_starter_source_dir
  environment  = local.pipeline_environment
  policy_jsons = concat(var.db_policy_jsons, [local.start_nodes_policy_json])
  timeout      = 60

  permissions_boundary = var.permissions_boundary
}

resource "aws_iam_role" "job_runner" {
  name = local.state_machine_name
  path = "/job-jockey/system/"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "states.amazonaws.com" }
      Condition = { StringEquals = { "aws:SourceAccount" = local.account_id } }
    }]
  })

  permissions_boundary = var.permissions_boundary
}

# Jobs can only be Lambda functions and task definitions tagged job-jockey:managed=true (the
# same check config apply makes), and their tasks can only use roles under /job-jockey/ that are
# not this system's own roles.
resource "aws_iam_role_policy" "job_runner" {
  name = "run-jobs"
  role = aws_iam_role.job_runner.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = "lambda:InvokeFunction", Resource = module.runner_steps.arn },
      {
        Sid       = "InvokeLambdaJobs"
        Effect    = "Allow"
        Action    = "lambda:InvokeFunction"
        Resource  = "arn:aws:lambda:${local.region}:${local.account_id}:function:*"
        Condition = { StringEquals = local.managed_tag }
      },
      {
        Sid       = "RunEcsJobs"
        Effect    = "Allow"
        Action    = "ecs:RunTask"
        Resource  = "arn:aws:ecs:${local.region}:${local.account_id}:task-definition/*"
        Condition = { StringEquals = local.managed_tag }
      },
      {
        Effect   = "Allow"
        Action   = ["ecs:StopTask", "ecs:DescribeTasks"]
        Resource = "arn:aws:ecs:${local.region}:${local.account_id}:task/*"
      },
      {
        # Managed rule that ecs:runTask.sync uses to learn when a task stops.
        Effect   = "Allow"
        Action   = ["events:PutTargets", "events:PutRule", "events:DescribeRule"]
        Resource = "arn:aws:events:${local.region}:${local.account_id}:rule/StepFunctionsGetEventsForECSTaskRule"
      },
      {
        Sid       = "PassJobTaskRoles"
        Effect    = "Allow"
        Action    = "iam:PassRole"
        Resource  = "arn:aws:iam::${local.account_id}:role/job-jockey/*"
        Condition = { StringEquals = { "iam:PassedToService" = "ecs-tasks.amazonaws.com" } }
      },
      {
        Sid      = "NeverPassSystemRoles"
        Effect   = "Deny"
        Action   = "iam:PassRole"
        Resource = "arn:aws:iam::${local.account_id}:role/job-jockey/system/*"
      },
    ]
  })
}

resource "aws_sfn_state_machine" "job_runner" {
  name     = local.state_machine_name
  type     = "STANDARD"
  role_arn = aws_iam_role.job_runner.arn
  definition = templatefile("${path.module}/job-runner.asl.json", {
    steps_function_arn = module.runner_steps.arn
  })
}

# Final statuses of job-runner executions go to the orchestrator.
resource "aws_cloudwatch_event_rule" "execution_status" {
  name = "${var.name}-job-runner-status"
  event_pattern = jsonencode({
    source        = ["aws.states"]
    "detail-type" = ["Step Functions Execution Status Change"]
    detail = {
      stateMachineArn = [aws_sfn_state_machine.job_runner.arn]
      status          = ["SUCCEEDED", "FAILED", "TIMED_OUT", "ABORTED"]
    }
  })
}

resource "aws_cloudwatch_event_target" "execution_status" {
  rule = aws_cloudwatch_event_rule.execution_status.name
  arn  = module.orchestrator.arn
}

resource "aws_lambda_permission" "execution_status" {
  statement_id  = "AllowEventBridge"
  action        = "lambda:InvokeFunction"
  function_name = module.orchestrator.function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.execution_status.arn
}

output "job_runner_arn" {
  value = aws_sfn_state_machine.job_runner.arn
}

output "job_runner_name" {
  value = aws_sfn_state_machine.job_runner.name
}

output "definition" {
  value = aws_sfn_state_machine.job_runner.definition
}

output "job_runner_policy_json" {
  value = aws_iam_role_policy.job_runner.policy
}

# Environment variables read by executionServiceFromEnv (packages/core/src/adapters/aws/runtime.ts).
output "environment" {
  value = { JOB_RUNNER_ARN = aws_sfn_state_machine.job_runner.arn }
}

# For the API (manual runs and stops) and the reconciler (finishing executions whose final status
# was missed, starting pipeline nodes, and stopping the nodes of timed-out pipeline runs).
output "execute_policy_json" {
  value = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = "states:StartExecution", Resource = aws_sfn_state_machine.job_runner.arn },
      { Effect = "Allow", Action = ["states:StopExecution", "states:DescribeExecution"], Resource = local.executions_arn },
    ]
  })
}

output "pipeline_starter_name" {
  value = module.pipeline_starter.function_name
}

output "orchestrator_policy_jsons" {
  value = module.orchestrator.policy_jsons
}

output "pipeline_starter_policy_jsons" {
  value = module.pipeline_starter.policy_jsons
}

output "start_nodes_policy_json" {
  value = local.start_nodes_policy_json
}

# For the API: job logs. Jobs log to log groups of their own, so any group in the account; the API
# only reads those of registered jobs.
output "logs_policy_json" {
  value = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = "logs:FilterLogEvents"
        Resource = "arn:aws:logs:${local.region}:${local.account_id}:log-group:*"
      },
      # ListTasks and DescribeTaskDefinition do not support resource-level permissions.
      { Effect = "Allow", Action = ["ecs:DescribeTaskDefinition", "ecs:ListTasks"], Resource = "*" },
      {
        Effect   = "Allow"
        Action   = "ecs:DescribeTasks"
        Resource = "arn:aws:ecs:${local.region}:${local.account_id}:task/*"
      },
    ]
  })
}

output "orchestrator_environment" {
  value = module.orchestrator.environment
}

output "function_names" {
  value = {
    runner_steps     = module.runner_steps.function_name
    orchestrator     = module.orchestrator.function_name
    pipeline_starter = module.pipeline_starter.function_name
  }
}
