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
  mock_resource "aws_sfn_state_machine" {
    defaults = { arn = "arn:aws:states:ap-northeast-1:123456789012:stateMachine:job-scheduler-test-job-runner" }
  }
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{}" }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "123456789012" }
  }
  mock_data "aws_region" {
    defaults = { region = "ap-northeast-1" }
  }
}

mock_provider "archive" {}

# Lambda bundles are build outputs; tests must not depend on them existing.
override_data {
  target = module.runner_steps.data.archive_file.this
  values = { output_path = "mock.zip", output_base64sha256 = "bW9jaw==" }
}

# Lambda bundles are build outputs; tests must not depend on them existing.
override_data {
  target = module.orchestrator.data.archive_file.this
  values = { output_path = "mock.zip", output_base64sha256 = "bW9jaw==" }
}

# Lambda bundles are build outputs; tests must not depend on them existing.
override_data {
  target = module.pipeline_starter.data.archive_file.this
  values = { output_path = "mock.zip", output_base64sha256 = "bW9jaw==" }
}

variables {
  name                        = "job-scheduler-test"
  runner_steps_source_dir     = "dist/runner-steps"
  orchestrator_source_dir     = "dist/orchestrator"
  pipeline_starter_source_dir = "dist/pipeline-starter"
  environment                 = { DATABASE_URL = "postgres://x" }
}

run "state_machine_only_runs_managed_jobs" {
  command = apply

  assert {
    condition = jsondecode(aws_iam_role.job_runner.assume_role_policy).Statement == [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "states.amazonaws.com" }
      Condition = { StringEquals = { "aws:SourceAccount" = "123456789012" } }
    }]
    error_message = "Only Step Functions of this account may assume the job runner role."
  }

  assert {
    condition = alltrue([
      for s in jsondecode(output.job_runner_policy_json).Statement :
      s.Effect == "Deny" || s.Resource != "*"
    ])
    error_message = "The job runner role must not be granted anything on every resource."
  }

  assert {
    condition = {
      for s in jsondecode(output.job_runner_policy_json).Statement : s.Sid => try(s.Condition, null) if can(s.Sid)
      } == {
      InvokeLambdaJobs     = { StringEquals = { "aws:ResourceTag/job-scheduler:managed" = "true" } }
      RunEcsJobs           = { StringEquals = { "aws:ResourceTag/job-scheduler:managed" = "true" } }
      PassJobTaskRoles     = { StringEquals = { "iam:PassedToService" = "ecs-tasks.amazonaws.com" } }
      NeverPassSystemRoles = null
    }
    error_message = "Jobs must be tagged job-scheduler:managed=true, and roles may only be passed to ECS tasks."
  }

  assert {
    condition = [
      for s in jsondecode(output.job_runner_policy_json).Statement : s.Resource if try(s.Sid, "") == "NeverPassSystemRoles" && s.Effect == "Deny"
    ] == ["arn:aws:iam::123456789012:role/job-scheduler/system/*"]
    error_message = "Job tasks must never get this system's own roles."
  }
}

run "definition_calls_the_steps_and_takes_timeouts_from_the_job" {
  command = apply

  assert {
    condition = (
      jsondecode(output.definition).States.Prepare.Parameters.FunctionName == module.runner_steps.arn &&
      jsondecode(output.definition).States.FinishAttempt.Parameters.FunctionName == module.runner_steps.arn
    )
    error_message = "Prepare and FinishAttempt must call the runner steps Lambda."
  }

  assert {
    condition = alltrue([
      for name in ["RunLambda", "RunEcs"] :
      jsondecode(output.definition).States[name].TimeoutSecondsPath == "$.timeoutSeconds" &&
      jsondecode(output.definition).States[name].Catch[0].ErrorEquals == ["States.ALL"] &&
      jsondecode(output.definition).States[name].Next == "FinishAttempt"
    ])
    error_message = "Each attempt must use the job's timeout and always reach FinishAttempt."
  }
}

run "final_statuses_reach_the_orchestrator" {
  command = apply

  assert {
    condition = jsondecode(aws_cloudwatch_event_rule.execution_status.event_pattern) == {
      source        = ["aws.states"]
      "detail-type" = ["Step Functions Execution Status Change"]
      detail = {
        stateMachineArn = [aws_sfn_state_machine.job_runner.arn]
        status          = ["SUCCEEDED", "FAILED", "TIMED_OUT", "ABORTED"]
      }
    }
    error_message = "The rule must match final statuses of this state machine only."
  }

  assert {
    condition     = aws_cloudwatch_event_target.execution_status.arn == module.orchestrator.arn
    error_message = "Status changes must go to the orchestrator."
  }
}

run "api_policies_are_limited_to_this_state_machine" {
  command = apply

  assert {
    condition = [for s in jsondecode(output.execute_policy_json).Statement : [s.Action, s.Resource]] == [
      ["states:StartExecution", aws_sfn_state_machine.job_runner.arn],
      [["states:StopExecution", "states:DescribeExecution"], "arn:aws:states:ap-northeast-1:123456789012:execution:job-scheduler-test-job-runner:*"],
    ]
    error_message = "The API may only start, stop and describe job runner executions."
  }


  assert {
    condition     = output.environment == { JOB_RUNNER_ARN = aws_sfn_state_machine.job_runner.arn }
    error_message = "The environment must point executionServiceFromEnv at the job runner."
  }
}

run "pipeline_lambdas_can_only_start_job_runner_executions" {
  command = apply

  assert {
    condition = [for s in jsondecode(output.start_nodes_policy_json).Statement : [s.Action, s.Resource]] == [
      ["states:StartExecution", aws_sfn_state_machine.job_runner.arn],
      ["states:DescribeExecution", "arn:aws:states:ap-northeast-1:123456789012:execution:job-scheduler-test-job-runner:*"],
    ]
    error_message = "Pipeline nodes may only be started as job-runner executions."
  }

  assert {
    condition = alltrue([
      for jsons in [output.orchestrator_policy_jsons, output.pipeline_starter_policy_jsons] :
      contains(jsons, output.start_nodes_policy_json)
    ])
    error_message = "The orchestrator and the pipeline-starter must be allowed to start pipeline nodes."
  }

  assert {
    condition = alltrue([
      for env in [module.orchestrator.environment, module.pipeline_starter.environment] :
      env.JOB_RUNNER_ARN == aws_sfn_state_machine.job_runner.arn && env.DATABASE_URL == "postgres://x"
    ])
    error_message = "The orchestrator and the pipeline-starter must start nodes on this job runner."
  }

  assert {
    condition     = module.pipeline_starter.function_name == "job-scheduler-test-pipeline-starter"
    error_message = "The pipeline-starter must have the name the scheduler module targets."
  }
}

run "queued_executions_wait_and_prepare_again" {
  command = apply

  assert {
    condition = (
      contains([for c in jsondecode(output.definition).States.Route.Choices : c.Next if c.Variable == "$.action" && c.StringEquals == "wait"], "Queued") &&
      jsondecode(output.definition).States.Queued.SecondsPath == "$.waitSeconds" &&
      jsondecode(output.definition).States.Queued.Next == "Prepare"
    )
    error_message = "Executions waiting for a slot must wait and then go through Prepare again."
  }

  assert {
    condition     = jsondecode(output.definition).States.Prepare.Parameters.Payload["input.$"] == "$$.Execution.Input"
    error_message = "Prepare must read the execution's input, which the state no longer holds after Queued."
  }
}
