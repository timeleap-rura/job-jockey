mock_provider "aws" {
  # The AWS provider validates ARN syntax even for mocked values.
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::123456789012:role/mock" }
  }
  mock_resource "aws_sqs_queue" {
    defaults = { arn = "arn:aws:sqs:ap-northeast-1:123456789012:mock" }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "123456789012" }
  }
  mock_data "aws_region" {
    defaults = { region = "ap-northeast-1" }
  }
}

variables {
  name = "job-jockey-test"
}

run "scheduler_role_only_starts_the_runners" {
  command = apply

  assert {
    condition = jsondecode(aws_iam_role.scheduler.assume_role_policy).Statement == [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "scheduler.amazonaws.com" }
      Condition = { StringEquals = { "aws:SourceAccount" = "123456789012" } }
    }]
    error_message = "Only EventBridge Scheduler of this account may assume the role."
  }

  assert {
    condition = [for s in jsondecode(aws_iam_role_policy.scheduler.policy).Statement : [s.Action, s.Resource]] == [
      ["states:StartExecution", "arn:aws:states:ap-northeast-1:123456789012:stateMachine:job-jockey-test-job-runner"],
      ["lambda:InvokeFunction", "arn:aws:lambda:ap-northeast-1:123456789012:function:job-jockey-test-pipeline-starter"],
      ["sqs:SendMessage", aws_sqs_queue.dead_letter.arn],
    ]
    error_message = "The scheduler role must only start the job runner and the pipeline starter, and use the DLQ."
  }
}

run "group_is_marked_as_managed" {
  command = apply

  assert {
    condition     = aws_scheduler_schedule_group.this.tags["job-jockey:managed"] == "true"
    error_message = "Schedules cannot be tagged, so their group must be tagged as managed by job-jockey."
  }
}

run "environment_describes_this_scheduler" {
  command = apply

  assert {
    condition = output.environment == {
      AWS_ACCOUNT_ID       = "123456789012"
      SCHEDULE_GROUP       = "job-jockey-test"
      JOB_RUNNER_ARN       = "arn:aws:states:ap-northeast-1:123456789012:stateMachine:job-jockey-test-job-runner"
      PIPELINE_STARTER_ARN = "arn:aws:lambda:ap-northeast-1:123456789012:function:job-jockey-test-pipeline-starter"
      SCHEDULER_ROLE_ARN   = aws_iam_role.scheduler.arn
      SCHEDULER_DLQ_ARN    = aws_sqs_queue.dead_letter.arn
    }
    error_message = "The environment must point configServiceFromEnv at this scheduler."
  }
}

run "sync_policy_is_limited_to_this_group" {
  command = apply

  assert {
    condition = jsondecode(output.sync_policy_json).Statement[0].Resource == (
      "arn:aws:scheduler:ap-northeast-1:123456789012:schedule/job-jockey-test/*"
    )
    error_message = "Schedule writes must be limited to this system's group."
  }

  assert {
    condition = jsondecode(output.sync_policy_json).Statement[2] == {
      Effect    = "Allow"
      Action    = "iam:PassRole"
      Resource  = aws_iam_role.scheduler.arn
      Condition = { StringEquals = { "iam:PassedToService" = "scheduler.amazonaws.com" } }
    }
    error_message = "Only the scheduler role may be passed, and only to EventBridge Scheduler."
  }

  assert {
    condition = (
      jsondecode(output.inspect_policy_json).Statement[3].Resource ==
      "arn:aws:secretsmanager:ap-northeast-1:123456789012:secret:job-jockey/*"
    )
    error_message = "Only the job-jockey/ secrets may be described."
  }

  assert {
    condition = alltrue([
      for s in jsondecode(output.inspect_policy_json).Statement :
      alltrue([for a in flatten([s.Action]) : can(regex(":(Get|Describe)", a))])
    ])
    error_message = "Inspecting job targets must be read-only."
  }
}

run "update_policy_only_updates_schedules_of_this_group" {
  command = apply

  assert {
    condition = jsondecode(output.update_policy_json).Statement[0] == {
      Effect   = "Allow"
      Action   = "scheduler:UpdateSchedule"
      Resource = "arn:aws:scheduler:ap-northeast-1:123456789012:schedule/job-jockey-test/*"
    }
    error_message = "The API may only update schedules of this system's group, not create or delete them."
  }

  assert {
    condition     = jsondecode(output.update_policy_json).Statement[1] == jsondecode(output.sync_policy_json).Statement[2]
    error_message = "Only the scheduler role may be passed, and only to EventBridge Scheduler."
  }
}
