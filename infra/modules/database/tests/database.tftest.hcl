mock_provider "aws" {
  mock_resource "aws_dsql_cluster" {
    defaults = {
      arn        = "arn:aws:dsql:ap-northeast-1:000000000000:cluster/abcdefghijklmnopqrstuvwxyz"
      identifier = "abcdefghijklmnopqrstuvwxyz"
    }
  }
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{}" }
  }
  mock_data "aws_region" {
    defaults = { region = "ap-northeast-1" }
  }
}

variables {
  name = "job-jockey-test"
}

run "cluster_is_protected_and_reached_with_iam" {
  command = apply

  assert {
    condition     = aws_dsql_cluster.this.deletion_protection_enabled
    error_message = "Deletion protection must be on by default."
  }

  assert {
    condition     = output.endpoint == "abcdefghijklmnopqrstuvwxyz.dsql.ap-northeast-1.on.aws"
    error_message = "The endpoint must be the cluster's in its region."
  }

  assert {
    condition = (
      data.aws_iam_policy_document.connect.statement[0].actions == toset(["dsql:DbConnectAdmin"]) &&
      data.aws_iam_policy_document.connect.statement[0].resources == toset([aws_dsql_cluster.this.arn])
    )
    error_message = "The Lambdas may only connect to this cluster."
  }
}

run "deletion_protection_can_be_turned_off" {
  command = plan

  variables {
    deletion_protection = false
  }

  assert {
    condition     = !aws_dsql_cluster.this.deletion_protection_enabled
    error_message = "deletion_protection must be passed through."
  }
}
