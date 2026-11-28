# One-time setup per AWS account, applied by an administrator with local state:
#   terraform init && terraform apply -var 'envs=["dev"]' -var region=... -var aws_account_id=... -var github_repository=...
# Creates the Terraform state bucket and the roles GitHub Actions assumes via OIDC. An account that
# hosts several environments lists them all in envs (one apply, one state); each keeps its own
# Terraform state (key job-jockey/<env>/terraform.tfstate) in the same bucket.
terraform {
  required_version = ">= 1.10"
  required_providers {
    aws = { source = "hashicorp/aws", version = "~> 6.0" }
  }
}

# The region the environments of this account are deployed to; the state bucket lives there too.
# It has to offer Aurora DSQL (docs/deployment.md).
variable "region" {
  type    = string
  default = "ap-northeast-1"
}

# The environments (dev / stg / prd) deployed to this account.
variable "envs" {
  type = list(string)
  validation {
    condition     = length(var.envs) > 0
    error_message = "List at least one environment."
  }
}

variable "aws_account_id" {
  type = string
}

# The deployment repository (<owner>/<name>) whose workflows deploy and preview the environment.
variable "github_repository" {
  type = string
}

# The part of the OIDC token's sub claim before ":environment:..." / ":pull_request". Repositories
# with immutable subjects (GET /repos/<owner>/<name>/actions/oidc/customization/sub shows
# use_immutable_subject) carry the IDs, e.g. "repo:<owner>@<owner id>/<name>@<repository id>"
# (sub_claim_prefix there). null is the default form, "repo:<owner>/<name>".
variable "github_subject_prefix" {
  type    = string
  default = null
}

provider "aws" {
  region              = var.region
  allowed_account_ids = [var.aws_account_id]
  default_tags {
    tags = { Project = "job-jockey", Env = join(" ", var.envs), ManagedBy = "terraform-bootstrap" }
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

# An account has at most one provider for GitHub Actions. When another system already created it,
# set this to use that one instead of creating it (Terraform then leaves it alone).
variable "use_existing_github_oidc_provider" {
  type    = bool
  default = false
}

resource "aws_iam_openid_connect_provider" "github" {
  count          = var.use_existing_github_oidc_provider ? 0 : 1
  url            = "https://token.actions.githubusercontent.com"
  client_id_list = ["sts.amazonaws.com"]
}

data "aws_iam_openid_connect_provider" "github" {
  count = var.use_existing_github_oidc_provider ? 1 : 0
  url   = "https://token.actions.githubusercontent.com"
}

locals {
  github_subject_prefix    = coalesce(var.github_subject_prefix, "repo:${var.github_repository}")
  github_oidc_provider_arn = one(concat(aws_iam_openid_connect_provider.github[*].arn, data.aws_iam_openid_connect_provider.github[*].arn))
}

# Deploys run in the GitHub environment named after the target environment, so only workflows that
# passed the protection rules of one of var.envs can assume the role.
data "aws_iam_policy_document" "deploy_assume" {
  statement {
    actions = ["sts:AssumeRoleWithWebIdentity"]
    principals {
      type        = "Federated"
      identifiers = [local.github_oidc_provider_arn]
    }
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:aud"
      values   = ["sts.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:sub"
      values   = [for env in var.envs : "${local.github_subject_prefix}:environment:${env}"]
    }
  }
}

resource "aws_iam_role" "deploy" {
  name               = "job-jockey-deploy"
  assume_role_policy = data.aws_iam_policy_document.deploy_assume.json
}

# Every role the stack creates (path /job-jockey/system/) carries this boundary, so whatever inline
# policy the deploy role writes, those roles stay within the services job-jockey runs on. Jobs' own
# roles (created outside the stack) are not affected.
resource "aws_iam_policy" "workload_boundary" {
  name = "job-jockey-workload-boundary"
  path = "/job-jockey/"
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect = "Allow"
      Action = [
        "dsql:*",
        "ecs:*",
        "events:*",
        "iam:PassRole",
        "lambda:*",
        "logs:*",
        "s3:*",
        "scheduler:*",
        "secretsmanager:DescribeSecret",
        "secretsmanager:GetSecretValue",
        "sqs:*",
        "states:*",
        "kms:Decrypt",
        "kms:GenerateDataKey*",
        # The Amazon Q Developer role (CloudWatchReadOnlyAccess) renders alarms.
        "cloudwatch:Describe*",
        "cloudwatch:Get*",
        "cloudwatch:List*",
      ]
      Resource = "*"
    }]
  })
}

locals {
  account_role_prefix = "arn:aws:iam::${var.aws_account_id}:role"
  stack_roles         = "${local.account_role_prefix}/job-jockey/*"
}

# Terraform apply of infra/envs/<env>, migrations, `jojo apply` and the console upload. Limited to
# the services the stack uses; IAM only for the stack's roles under /job-jockey/, which must carry
# the workload boundary, so the role cannot grant itself or anything else more than that.
data "aws_iam_policy_document" "deploy" {
  statement {
    sid = "Services"
    actions = [
      "acm:*",
      "chatbot:*",
      "cloudfront:*",
      "cloudwatch:*",
      "cognito-idp:*",
      "dsql:*",
      "events:*",
      "kms:*",
      "lambda:*",
      "logs:*",
      "route53:*",
      "scheduler:*",
      "sns:*",
      "sqs:*",
      "states:*",
      "wafv2:*",
    ]
    resources = ["*"]
  }

  # Terraform state, the console and the archive buckets.
  statement {
    sid       = "Buckets"
    actions   = ["s3:*"]
    resources = ["arn:aws:s3:::job-jockey-*", "arn:aws:s3:::job-jockey-*/*"]
  }

  statement {
    sid       = "IamRead"
    actions   = ["iam:Get*", "iam:List*"]
    resources = ["*"]
  }

  statement {
    sid = "StackRolesWithBoundary"
    actions = [
      "iam:CreateRole",
      "iam:PutRolePolicy",
      "iam:AttachRolePolicy",
      "iam:PutRolePermissionsBoundary",
    ]
    resources = [local.stack_roles]
    condition {
      test     = "StringEquals"
      variable = "iam:PermissionsBoundary"
      values   = [aws_iam_policy.workload_boundary.arn]
    }
  }

  statement {
    sid = "StackRoles"
    actions = [
      "iam:DeleteRole",
      "iam:UpdateRole",
      "iam:UpdateRoleDescription",
      "iam:UpdateAssumeRolePolicy",
      "iam:TagRole",
      "iam:UntagRole",
      "iam:DeleteRolePolicy",
      "iam:DetachRolePolicy",
      "iam:PassRole",
    ]
    resources = [local.stack_roles]
  }

  # DSQL and Amazon Q Developer create their service-linked roles on first use.
  statement {
    sid       = "ServiceLinkedRoles"
    actions   = ["iam:CreateServiceLinkedRole"]
    resources = ["${local.account_role_prefix}/aws-service-role/*"]
  }
}

resource "aws_iam_policy" "deploy" {
  name   = "job-jockey-deploy"
  policy = data.aws_iam_policy_document.deploy.json
}

resource "aws_iam_role_policy_attachment" "deploy" {
  role       = aws_iam_role.deploy.name
  policy_arn = aws_iam_policy.deploy.arn
}

# Pull request workflows preview config changes with `jojo diff`. Any pull request in the
# repository can assume this role, so it may only invoke config-plan, which refuses to apply and
# cannot write schedules (infra/modules/scheduler).
data "aws_iam_policy_document" "config_plan_assume" {
  statement {
    actions = ["sts:AssumeRoleWithWebIdentity"]
    principals {
      type        = "Federated"
      identifiers = [local.github_oidc_provider_arn]
    }
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:aud"
      values   = ["sts.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:sub"
      values   = ["${local.github_subject_prefix}:pull_request"]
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
      Resource = [for env in var.envs : "arn:aws:lambda:${var.region}:${var.aws_account_id}:function:job-jockey-${env}-config-plan"]
    }]
  })
}

output "region" {
  value = var.region
}

output "tfstate_bucket" {
  value = aws_s3_bucket.tfstate.bucket
}

output "deploy_role_arn" {
  value = aws_iam_role.deploy.arn
}

output "workload_boundary_arn" {
  value = aws_iam_policy.workload_boundary.arn
}

output "config_plan_role_arn" {
  value = aws_iam_role.config_plan.arn
}
