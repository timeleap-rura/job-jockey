terraform {
  required_providers {
    aws = { source = "hashicorp/aws", version = "~> 6.0" }
  }
}

variable "name" {
  type = string
}

variable "deletion_protection" {
  type    = bool
  default = true
}

data "aws_region" "current" {}

# Aurora DSQL: serverless PostgreSQL-compatible, billed by use (DPU) and storage, with nothing
# provisioned. It is reached over its public endpoint with IAM auth tokens (no VPC, no passwords),
# which the Lambdas outside the VPC can do directly.
resource "aws_dsql_cluster" "this" {
  deletion_protection_enabled = var.deletion_protection
  tags                        = { Name = var.name }
}

output "endpoint" {
  value = "${aws_dsql_cluster.this.identifier}.dsql.${data.aws_region.current.region}.on.aws"
}

output "cluster_identifier" {
  value = aws_dsql_cluster.this.identifier
}

output "connect_policy_json" {
  description = "IAM policy for connecting to the cluster as its admin role (the Lambdas, db/client.ts)."
  value       = data.aws_iam_policy_document.connect.json
}

data "aws_iam_policy_document" "connect" {
  statement {
    actions   = ["dsql:DbConnectAdmin"]
    resources = [aws_dsql_cluster.this.arn]
  }
}
