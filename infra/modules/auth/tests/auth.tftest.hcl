mock_provider "aws" {
  # The AWS provider validates ARN syntax even for mocked values.
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::000000000000:role/mock" }
  }
  mock_resource "aws_lambda_function" {
    defaults = { arn = "arn:aws:lambda:ap-northeast-1:000000000000:function:mock" }
  }
  mock_resource "aws_lb" {
    defaults = { arn = "arn:aws:elasticloadbalancing:ap-northeast-1:000000000000:loadbalancer/app/mock/0" }
  }
  mock_resource "aws_lb_target_group" {
    defaults = { arn = "arn:aws:elasticloadbalancing:ap-northeast-1:000000000000:targetgroup/mock/0" }
  }
  mock_resource "aws_lb_listener" {
    defaults = { arn = "arn:aws:elasticloadbalancing:ap-northeast-1:000000000000:listener/app/mock/0/0" }
  }
  mock_resource "aws_s3_bucket" {
    defaults = { arn = "arn:aws:s3:::mock" }
  }
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{}" }
  }
  mock_data "aws_region" {
    defaults = { region = "ap-northeast-1" }
  }
  mock_resource "aws_cognito_user_pool" {
    defaults = { id = "ap-northeast-1_test", arn = "arn:aws:cognito-idp:ap-northeast-1:000000000000:userpool/ap-northeast-1_test" }
  }
  mock_resource "aws_cognito_resource_server" {
    defaults = { identifier = "job-scheduler" }
  }
}

mock_provider "archive" {}

# Lambda bundles are build outputs; tests must not depend on them existing.
override_data {
  target = module.pre_token_generation.data.archive_file.this
  values = { output_path = "mock.zip", output_base64sha256 = "bW9jaw==" }
}

variables {
  name                            = "job-scheduler-test"
  domain_prefix                   = "job-scheduler-test"
  app_origins                     = ["https://jobs.example.com"]
  role_group_mapping              = { operator = ["job-operators"], viewer = ["engineering"] }
  m2m_clients                     = { github-actions = ["read", "execute"], reporter = ["read"] }
  pre_token_generation_source_dir = "dist/pre-token-generation"
}

run "user_pool_is_closed_and_customizes_access_tokens" {
  command = apply

  assert {
    condition     = aws_cognito_user_pool.this.admin_create_user_config[0].allow_admin_create_user_only
    error_message = "Self sign-up must be disabled."
  }

  assert {
    condition     = aws_cognito_user_pool.this.user_pool_tier == "ESSENTIALS"
    error_message = "Access token customization requires the Essentials tier."
  }

  assert {
    condition     = aws_cognito_user_pool.this.lambda_config[0].pre_token_generation_config[0].lambda_version == "V2_0"
    error_message = "The pre token generation trigger must use the V2 event (access token claims)."
  }
}

run "spa_client_without_saml_uses_cognito_users" {
  command = apply

  assert {
    condition     = aws_cognito_user_pool_client.spa.supported_identity_providers == toset(["COGNITO"])
    error_message = "Without SAML metadata the SPA client must use Cognito users only."
  }

  assert {
    condition     = length(aws_cognito_identity_provider.google) == 0 && output.identity_provider == null
    error_message = "No SAML IdP must be created without metadata."
  }

  assert {
    condition     = aws_cognito_user_pool_client.spa.callback_urls == toset(["https://jobs.example.com/auth/callback"])
    error_message = "The callback must be the console's /auth/callback."
  }

  assert {
    condition     = !aws_cognito_user_pool_client.spa.generate_secret && aws_cognito_user_pool_client.spa.allowed_oauth_flows == toset(["code"])
    error_message = "The SPA must be a public client using the code flow."
  }
}

run "spa_client_with_saml_uses_google_only" {
  command = apply

  variables {
    saml_metadata_xml = "<EntityDescriptor/>"
  }

  assert {
    condition     = aws_cognito_user_pool_client.spa.supported_identity_providers == toset(["Google"])
    error_message = "With SAML configured the SPA client must only use Google."
  }

  assert {
    condition     = aws_cognito_identity_provider.google[0].attribute_mapping["custom:groups"] == "groups"
    error_message = "Group membership must be mapped to custom:groups."
  }

  assert {
    condition     = output.identity_provider == "Google"
    error_message = "The console must be told to go straight to Google."
  }
}

run "m2m_clients_get_only_their_scopes" {
  command = apply

  assert {
    condition = {
      for k, c in aws_cognito_user_pool_client.m2m : k => c.allowed_oauth_scopes
      } == {
      github-actions = toset(["job-scheduler/read", "job-scheduler/execute"])
      reporter       = toset(["job-scheduler/read"])
    }
    error_message = "M2M clients must get exactly their configured scopes."
  }

  assert {
    condition     = alltrue([for c in aws_cognito_user_pool_client.m2m : c.generate_secret && c.allowed_oauth_flows == toset(["client_credentials"])])
    error_message = "M2M clients must be confidential and use client_credentials only."
  }
}

run "m2m_clients_reject_unknown_permissions" {
  command = plan

  variables {
    m2m_clients = { bad = ["admin"] }
  }

  expect_failures = [aws_cognito_user_pool_client.m2m]
}
