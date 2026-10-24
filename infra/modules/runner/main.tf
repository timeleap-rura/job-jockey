# Job execution (docs/design.md §2.3): the job-runner state machine, the Lambda steps it calls, and
# the orchestrator that records final statuses from its Execution Status Change events. Also
# applied to MiniStack for local development (infra/envs/local).
terraform {
  required_providers {
    aws = { source = "hashicorp/aws", version = "~> 6.0" }
  }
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

variable "environment" {
  description = "Database settings for the Lambdas (DB_* for the Data API, or DATABASE_URL locally)."
  type        = map(string)
}

variable "db_policy_jsons" {
  description = "Policies the Lambdas need to reach the database (the Data API policy; none locally)."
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
  executions_arn     = "arn:aws:states:${local.region}:${local.account_id}:execution:${local.state_machine_name}:*"
  managed_tag        = { "aws:ResourceTag/job-scheduler:managed" = "true" }
}

module "runner_steps" {
  source       = "../lambda_function"
  name         = "${var.name}-runner-steps"
  source_dir   = var.runner_steps_source_dir
  environment  = var.environment
  policy_jsons = var.db_policy_jsons
  timeout      = 60
}

module "orchestrator" {
  source       = "../lambda_function"
  name         = "${var.name}-orchestrator"
  source_dir   = var.orchestrator_source_dir
  environment  = var.environment
  policy_jsons = var.db_policy_jsons
  timeout      = 60
}

resource "aws_iam_role" "job_runner" {
  name = local.state_machine_name
  path = "/job-scheduler/system/"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "states.amazonaws.com" }
      Condition = { StringEquals = { "aws:SourceAccount" = local.account_id } }
    }]
  })
}

# Jobs can only be Lambda functions and task definitions tagged job-scheduler:managed=true (the
# same check config apply makes), and their tasks can only use roles under /job-scheduler/ that are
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
        Resource  = "arn:aws:iam::${local.account_id}:role/job-scheduler/*"
        Condition = { StringEquals = { "iam:PassedToService" = "ecs-tasks.amazonaws.com" } }
      },
      {
        Sid      = "NeverPassSystemRoles"
        Effect   = "Deny"
        Action   = "iam:PassRole"
        Resource = "arn:aws:iam::${local.account_id}:role/job-scheduler/system/*"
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

# For the API: manual runs and stops.
output "execute_policy_json" {
  value = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = "states:StartExecution", Resource = aws_sfn_state_machine.job_runner.arn },
      { Effect = "Allow", Action = ["states:StopExecution", "states:DescribeExecution"], Resource = local.executions_arn },
    ]
  })
}

# For the reconciler: finishing executions whose final status was missed.
output "describe_policy_json" {
  value = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Action = "states:DescribeExecution", Resource = local.executions_arn }]
  })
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
      # Neither supports resource-level permissions.
      { Effect = "Allow", Action = ["ecs:DescribeTaskDefinition", "ecs:ListTasks"], Resource = "*" },
    ]
  })
}
