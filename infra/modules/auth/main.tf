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

variable "domain_prefix" {
  description = "Cognito domain prefix (<prefix>.auth.<region>.amazoncognito.com)."
  type        = string
}

variable "app_origins" {
  description = "Origins serving the console, e.g. [\"https://jobs.example.com\"]."
  type        = list(string)
}

variable "saml_metadata_xml" {
  description = <<-EOT
    Google Workspace SAML app IdP metadata. Leave null on the first apply: the SAML app needs the
    pool's ACS URL and entity ID (see outputs), which exist only after the pool is created.
  EOT
  type        = string
  default     = null
}

variable "saml_groups_attribute" {
  description = "SAML attribute name the Google Workspace app sends group membership as."
  type        = string
  default     = "groups"
}

variable "role_group_mapping" {
  description = "Role => Google Workspace group names, e.g. { operator = [\"job-operators\"] }."
  type        = map(list(string))
}

variable "m2m_clients" {
  description = "Machine clients (client_credentials) => permissions (read, execute)."
  type        = map(list(string))
  default     = {}
}

variable "pre_token_generation_source_dir" {
  type = string
}

variable "deletion_protection" {
  type    = bool
  default = true
}

data "aws_region" "current" {}

locals {
  saml_provider_name = "GoogleWorkspace"
  saml_enabled       = var.saml_metadata_xml != null
  scopes             = ["read", "execute"]
}

module "pre_token_generation" {
  source     = "../lambda_function"
  name       = "${var.name}-pre-token-generation"
  source_dir = var.pre_token_generation_source_dir
  timeout    = 5
  environment = {
    ROLE_GROUP_MAPPING = jsonencode(var.role_group_mapping)
  }

  permissions_boundary = var.permissions_boundary
}

resource "aws_lambda_permission" "pre_token_generation" {
  statement_id  = "AllowCognitoInvoke"
  action        = "lambda:InvokeFunction"
  function_name = module.pre_token_generation.function_name
  principal     = "cognito-idp.amazonaws.com"
  source_arn    = aws_cognito_user_pool.this.arn
}

resource "aws_cognito_user_pool" "this" {
  name                = var.name
  user_pool_tier      = "ESSENTIALS" # required for access token customization
  deletion_protection = var.deletion_protection ? "ACTIVE" : "INACTIVE"

  # Users come from Google Workspace only; nobody can sign up.
  admin_create_user_config {
    allow_admin_create_user_only = true
  }

  schema {
    name                     = "groups"
    attribute_data_type      = "String"
    mutable                  = true
    developer_only_attribute = false
    string_attribute_constraints {
      min_length = 0
      max_length = 2048
    }
  }

  lambda_config {
    pre_token_generation_config {
      lambda_arn     = module.pre_token_generation.arn
      lambda_version = "V2_0"
    }
  }

  lifecycle {
    # Cognito does not allow changing custom attributes once created.
    ignore_changes = [schema]
  }
}

resource "aws_cognito_user_pool_domain" "this" {
  domain       = var.domain_prefix
  user_pool_id = aws_cognito_user_pool.this.id
}

resource "aws_cognito_identity_provider" "google" {
  count         = local.saml_enabled ? 1 : 0
  user_pool_id  = aws_cognito_user_pool.this.id
  provider_name = local.saml_provider_name
  provider_type = "SAML"

  provider_details = {
    MetadataFile = var.saml_metadata_xml
    IDPSignout   = "false"
  }

  attribute_mapping = {
    email           = "email"
    "custom:groups" = var.saml_groups_attribute
  }
}

resource "aws_cognito_resource_server" "this" {
  user_pool_id = aws_cognito_user_pool.this.id
  identifier   = "job-jockey"
  name         = "job-jockey"

  dynamic "scope" {
    for_each = local.scopes
    content {
      scope_name        = scope.value
      scope_description = "job-jockey ${scope.value}"
    }
  }
}

resource "aws_cognito_user_pool_client" "spa" {
  name                                 = "${var.name}-spa"
  user_pool_id                         = aws_cognito_user_pool.this.id
  generate_secret                      = false
  allowed_oauth_flows_user_pool_client = true
  allowed_oauth_flows                  = ["code"]
  allowed_oauth_scopes                 = ["openid", "email", "profile"]
  callback_urls                        = [for o in var.app_origins : "${o}/auth/callback"]
  logout_urls                          = var.app_origins
  # Before the SAML IdP is configured only admin-created Cognito users can sign in.
  supported_identity_providers  = local.saml_enabled ? [local.saml_provider_name] : ["COGNITO"]
  explicit_auth_flows           = ["ALLOW_REFRESH_TOKEN_AUTH"]
  prevent_user_existence_errors = "ENABLED"
  enable_token_revocation       = true
  access_token_validity         = 1
  id_token_validity             = 1
  refresh_token_validity        = 12
  token_validity_units {
    access_token  = "hours"
    id_token      = "hours"
    refresh_token = "hours"
  }

  depends_on = [aws_cognito_identity_provider.google]
}

resource "aws_cognito_user_pool_client" "m2m" {
  for_each                             = var.m2m_clients
  name                                 = "${var.name}-m2m-${each.key}"
  user_pool_id                         = aws_cognito_user_pool.this.id
  generate_secret                      = true
  allowed_oauth_flows_user_pool_client = true
  allowed_oauth_flows                  = ["client_credentials"]
  allowed_oauth_scopes                 = [for p in each.value : "${aws_cognito_resource_server.this.identifier}/${p}"]
  supported_identity_providers         = ["COGNITO"]
  enable_token_revocation              = true
  access_token_validity                = 1
  token_validity_units {
    access_token = "hours"
  }

  lifecycle {
    precondition {
      condition     = alltrue([for p in each.value : contains(local.scopes, p)])
      error_message = "m2m client permissions must be a subset of ${jsonencode(local.scopes)}."
    }
  }
}

output "user_pool_id" {
  value = aws_cognito_user_pool.this.id
}

output "issuer" {
  value = "https://cognito-idp.${data.aws_region.current.region}.amazonaws.com/${aws_cognito_user_pool.this.id}"
}

output "domain_url" {
  value = "https://${aws_cognito_user_pool_domain.this.domain}.auth.${data.aws_region.current.region}.amazoncognito.com"
}

output "identity_provider" {
  description = "Provider the console should send users to directly, skipping the Cognito UI."
  value       = local.saml_enabled ? local.saml_provider_name : null
}

output "spa_client_id" {
  value = aws_cognito_user_pool_client.spa.id
}

output "saml_sp_settings" {
  description = "Values to enter in the Google Workspace SAML app."
  value = {
    acs_url   = "https://${aws_cognito_user_pool_domain.this.domain}.auth.${data.aws_region.current.region}.amazoncognito.com/saml2/idpresponse"
    entity_id = "urn:amazon:cognito:sp:${aws_cognito_user_pool.this.id}"
  }
}

output "m2m_clients" {
  value = {
    for k, c in aws_cognito_user_pool_client.m2m : k => { client_id = c.id, client_secret = c.client_secret }
  }
  sensitive = true
}
