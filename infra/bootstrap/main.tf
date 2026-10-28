# One-time setup per AWS account, applied by an administrator with local state:
#   terraform init && terraform apply -var env=dev -var aws_account_id=... -var github_repository=...
# Creates the Terraform state bucket and the role GitHub Actions assumes via OIDC.
terraform {
  required_version = ">= 1.10"
  required_providers {
    aws = { source = "hashicorp/aws", version = "~> 6.0" }
  }
}

variable "env" {
  type = string
}

variable "aws_account_id" {
  type = string
}

# The deployment repository (<owner>/<name>) whose workflows deploy and preview the environment.
variable "github_repository" {
  type = string
}

provider "aws" {
  region              = "ap-northeast-1"
  allowed_account_ids = [var.aws_account_id]
  default_tags {
    tags = { Project = "job-jockey", Env = var.env, ManagedBy = "terraform-bootstrap" }
  }
}

resource "aws_s3_bucket" "tfstate" {
  bucket = "job-jockey-tfstate-${var.aws_account_id}"
  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_s3_bucket_versioning" "tfstate" {
  bucket = aws_s3_bucket.tfstate.id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "tfstate" {
  bucket = aws_s3_bucket.tfstate.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_public_access_block" "tfstate" {
  bucket                  = aws_s3_bucket.tfstate.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_iam_openid_connect_provider" "github" {
  url            = "https://token.actions.githubusercontent.com"
  client_id_list = ["sts.amazonaws.com"]
}

# Deploys run in the GitHub environment named after var.env, so only workflows that passed that
# environment's protection rules can assume the role.
data "aws_iam_policy_document" "deploy_assume" {
  statement {
    actions = ["sts:AssumeRoleWithWebIdentity"]
    principals {
      type        = "Federated"
      identifiers = [aws_iam_openid_connect_provider.github.arn]
    }
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:aud"
      values   = ["sts.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:sub"
      values   = ["repo:${var.github_repository}:environment:${var.env}"]
    }
  }
}

resource "aws_iam_role" "deploy" {
  name               = "job-jockey-deploy"
  assume_role_policy = data.aws_iam_policy_document.deploy_assume.json
}

# TODO: narrow down once the set of managed services settles.
resource "aws_iam_role_policy_attachment" "deploy" {
  role       = aws_iam_role.deploy.name
  policy_arn = "arn:aws:iam::aws:policy/AdministratorAccess"
}

# Pull request workflows preview config changes with `jojo diff`. Any pull request in the
# repository can assume this role, so it may only invoke config-plan, which refuses to apply and
# cannot write schedules (infra/modules/scheduler).
data "aws_iam_policy_document" "config_plan_assume" {
  statement {
    actions = ["sts:AssumeRoleWithWebIdentity"]
    principals {
      type        = "Federated"
      identifiers = [aws_iam_openid_connect_provider.github.arn]
    }
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:aud"
      values   = ["sts.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:sub"
      values   = ["repo:${var.github_repository}:pull_request"]
    }
  }
}

resource "aws_iam_role" "config_plan" {
  name               = "job-jockey-config-plan"
  assume_role_policy = data.aws_iam_policy_document.config_plan_assume.json
}

resource "aws_iam_role_policy" "config_plan" {
  name = "invoke-config-plan"
  role = aws_iam_role.config_plan.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = "lambda:InvokeFunction"
      Resource = "arn:aws:lambda:ap-northeast-1:${var.aws_account_id}:function:job-jockey-${var.env}-config-plan"
    }]
  })
}

output "tfstate_bucket" {
  value = aws_s3_bucket.tfstate.bucket
}

output "deploy_role_arn" {
  value = aws_iam_role.deploy.arn
}

output "config_plan_role_arn" {
  value = aws_iam_role.config_plan.arn
}
