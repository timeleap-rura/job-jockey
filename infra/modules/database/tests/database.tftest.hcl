mock_provider "aws" {
  mock_resource "aws_rds_cluster" {
    defaults = {
      arn                = "arn:aws:rds:ap-northeast-1:000000000000:cluster:mock"
      master_user_secret = [{ secret_arn = "arn:aws:secretsmanager:ap-northeast-1:000000000000:secret:db" }]
    }
  }
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{}" }
  }
}

variables {
  name       = "job-scheduler-test"
  vpc_id     = "vpc-0123456789abcdef0"
  subnet_ids = ["subnet-a", "subnet-c"]
}

run "cluster_is_data_api_only_and_encrypted" {
  # apply: the security group's ingress set is only known after apply.
  command = apply

  assert {
    condition     = aws_rds_cluster.this.enable_http_endpoint
    error_message = "The Data API must be enabled."
  }

  assert {
    condition     = aws_rds_cluster.this.storage_encrypted
    error_message = "Storage must be encrypted."
  }

  assert {
    condition     = aws_rds_cluster.this.manage_master_user_password
    error_message = "The master password must be managed by RDS (Secrets Manager)."
  }

  assert {
    condition     = length(aws_security_group.this.ingress) == 0
    error_message = "The cluster must not accept network connections."
  }

  assert {
    condition     = alltrue([for i in aws_rds_cluster_instance.this : !i.publicly_accessible])
    error_message = "Instances must not be publicly accessible."
  }
}

run "min_capacity_zero_auto_pauses" {
  command = plan

  assert {
    condition     = aws_rds_cluster.this.serverlessv2_scaling_configuration[0].seconds_until_auto_pause == 3600
    error_message = "min_capacity 0 must enable auto-pause."
  }

  assert {
    condition     = aws_rds_cluster.this.skip_final_snapshot == false
    error_message = "Deletion protection (default) must keep a final snapshot."
  }
}

# seconds_until_auto_pause is optional+computed, so "not set" cannot be asserted on a plan;
# the module only sets it when min_capacity is 0 (checked above).
run "positive_min_capacity_without_deletion_protection" {
  command = plan

  variables {
    min_capacity        = 0.5
    deletion_protection = false
  }

  assert {
    condition     = aws_rds_cluster.this.serverlessv2_scaling_configuration[0].min_capacity == 0.5
    error_message = "min_capacity must be passed through."
  }

  assert {
    condition     = aws_rds_cluster.this.skip_final_snapshot && aws_rds_cluster.this.final_snapshot_identifier == null
    error_message = "Without deletion protection no final snapshot is taken."
  }
}
