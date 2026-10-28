mock_provider "aws" {
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{}" }
  }
  # The AWS provider validates ARN syntax even for mocked values (runs that apply).
  mock_resource "aws_cloudfront_function" {
    defaults = { arn = "arn:aws:cloudfront::000000000000:function/mock" }
  }
  mock_resource "aws_cloudfront_distribution" {
    defaults = { arn = "arn:aws:cloudfront::000000000000:distribution/MOCK" }
  }
}

mock_provider "aws" {
  alias = "us_east_1"
  mock_resource "aws_wafv2_ip_set" {
    defaults = { arn = "arn:aws:wafv2:us-east-1:000000000000:global/ipset/mock/0" }
  }
  mock_resource "aws_wafv2_web_acl" {
    defaults = { arn = "arn:aws:wafv2:us-east-1:000000000000:global/webacl/mock/0" }
  }
  mock_resource "aws_acm_certificate" {
    defaults = {
      arn = "arn:aws:acm:us-east-1:000000000000:certificate/issued"
      domain_validation_options = [{
        domain_name           = "jobs.example.com"
        resource_record_name  = "_abc.jobs.example.com."
        resource_record_type  = "CNAME"
        resource_record_value = "_def.acm-validations.aws."
      }]
    }
  }
}

variables {
  name                    = "job-jockey-test"
  api_function_name       = "job-jockey-test-api"
  api_function_url_domain = "abcdefg.lambda-url.ap-northeast-1.on.aws"
  allowed_cidrs           = ["192.0.2.10/32", "198.51.100.0/24"]
}

run "waf_blocks_everything_but_allowed_ips" {
  command = plan

  assert {
    condition     = length(aws_wafv2_web_acl.this.default_action[0].block) == 1
    error_message = "WAF must block by default."
  }

  assert {
    condition     = aws_wafv2_ip_set.allowed.addresses == toset(var.allowed_cidrs)
    error_message = "WAF must allow exactly the configured CIDRs."
  }

  assert {
    condition = [for r in aws_wafv2_web_acl.this.rule : r.name if length(r.action) > 0 && length(r.action[0].allow) > 0] == [
      "allow-internal-ips"
    ]
    error_message = "The IP set rule must be the only allow rule."
  }

  assert {
    condition     = aws_wafv2_web_acl.this.scope == "CLOUDFRONT"
    error_message = "The web ACL must be attachable to CloudFront."
  }
}

run "console_bucket_is_private" {
  command = plan

  assert {
    condition = alltrue([
      aws_s3_bucket_public_access_block.site.block_public_acls,
      aws_s3_bucket_public_access_block.site.block_public_policy,
      aws_s3_bucket_public_access_block.site.ignore_public_acls,
      aws_s3_bucket_public_access_block.site.restrict_public_buckets,
    ])
    error_message = "The console bucket must block all public access."
  }

  assert {
    condition     = aws_cloudfront_origin_access_control.site.signing_behavior == "always"
    error_message = "CloudFront must sign every request to S3."
  }
}

run "api_is_routed_privately_and_never_cached" {
  command = plan

  assert {
    condition     = one(aws_cloudfront_distribution.this.ordered_cache_behavior).path_pattern == "/api/*"
    error_message = "/api/* must have its own behavior."
  }

  assert {
    condition     = one(aws_cloudfront_distribution.this.ordered_cache_behavior).target_origin_id == "api"
    error_message = "/api/* must go to the API origin."
  }

  assert {
    condition     = one(aws_cloudfront_distribution.this.ordered_cache_behavior).viewer_protocol_policy == "https-only"
    error_message = "/api/* must require HTTPS."
  }

  assert {
    condition     = one(aws_cloudfront_distribution.this.ordered_cache_behavior).cache_policy_id == data.aws_cloudfront_cache_policy.caching_disabled.id
    error_message = "/api/* must bypass the cache."
  }

  assert {
    condition = one([
      for o in aws_cloudfront_distribution.this.origin : o if o.origin_id == "api"
      ]).domain_name == "abcdefg.lambda-url.ap-northeast-1.on.aws" && one([
      for o in aws_cloudfront_distribution.this.origin : one(o.custom_origin_config).origin_protocol_policy if o.origin_id == "api"
    ]) == "https-only"
    error_message = "The API origin must be the function URL, over HTTPS."
  }
}

run "only_the_distribution_signs_api_requests" {
  command = apply

  assert {
    condition = (
      aws_cloudfront_origin_access_control.api.origin_access_control_origin_type == "lambda" &&
      aws_cloudfront_origin_access_control.api.signing_behavior == "always" &&
      one([for o in aws_cloudfront_distribution.this.origin : o.origin_access_control_id if o.origin_id == "api"]) == aws_cloudfront_origin_access_control.api.id
    )
    error_message = "CloudFront must sign every request to the function URL."
  }

  assert {
    condition = alltrue([
      for p in [aws_lambda_permission.api_url, aws_lambda_permission.api_invoke] :
      p.principal == "cloudfront.amazonaws.com" && p.source_arn == aws_cloudfront_distribution.this.arn && p.function_name == "job-jockey-test-api"
    ])
    error_message = "Only this distribution may invoke the API."
  }

  assert {
    condition     = aws_lambda_permission.api_url.action == "lambda:InvokeFunctionUrl" && aws_lambda_permission.api_url.function_url_auth_type == "AWS_IAM"
    error_message = "The distribution must be allowed to call the IAM-authenticated function URL."
  }

  assert {
    condition     = aws_lambda_permission.api_invoke.action == "lambda:InvokeFunction" && aws_lambda_permission.api_invoke.invoked_via_function_url
    error_message = "The distribution may invoke the function only through its URL."
  }

  assert {
    condition     = aws_cloudfront_function.api_request.code == file("api-request.js")
    error_message = "The viewer request function must be the file the local stack runs."
  }

  assert {
    condition     = one(one(aws_cloudfront_distribution.this.ordered_cache_behavior).function_association).function_arn == aws_cloudfront_function.api_request.arn
    error_message = "/api/* must move the bearer token out of the way of the origin access control."
  }
}

run "spa_rewrite_keeps_asset_paths" {
  command = plan

  assert {
    condition     = strcontains(aws_cloudfront_function.spa_rewrite.code, "includes(\".\")")
    error_message = "The SPA rewrite must leave file paths alone."
  }
}

run "a_domain_in_a_hosted_zone_gets_its_certificate_and_record" {
  command = apply

  variables {
    domain_name     = "jobs.example.com"
    route53_zone_id = "Z0123456789"
  }

  assert {
    condition     = aws_acm_certificate.console[0].domain_name == "jobs.example.com" && aws_acm_certificate.console[0].validation_method == "DNS"
    error_message = "A DNS-validated certificate must be issued for the domain."
  }

  assert {
    condition     = aws_route53_record.certificate_validation[0].name == "_abc.jobs.example.com." && aws_route53_record.certificate_validation[0].zone_id == "Z0123456789"
    error_message = "The validation record must be created in the zone."
  }

  assert {
    condition     = aws_cloudfront_distribution.this.viewer_certificate[0].acm_certificate_arn == "arn:aws:acm:us-east-1:000000000000:certificate/issued"
    error_message = "The distribution must use the issued certificate once it is validated."
  }

  assert {
    condition     = aws_route53_record.console[0].name == "jobs.example.com" && aws_route53_record.console[0].alias[0].name == aws_cloudfront_distribution.this.domain_name
    error_message = "The domain must point at the distribution."
  }

  assert {
    condition     = output.origin == "https://jobs.example.com"
    error_message = "The console origin must be the domain."
  }
}

run "a_given_certificate_is_used_as_is" {
  command = apply

  variables {
    domain_name         = "jobs.example.com"
    route53_zone_id     = "Z0123456789"
    acm_certificate_arn = "arn:aws:acm:us-east-1:000000000000:certificate/given"
  }

  assert {
    condition     = length(aws_acm_certificate.console) == 0 && length(aws_route53_record.certificate_validation) == 0
    error_message = "No certificate must be issued when one is given."
  }

  assert {
    condition     = aws_cloudfront_distribution.this.viewer_certificate[0].acm_certificate_arn == "arn:aws:acm:us-east-1:000000000000:certificate/given" && length(aws_route53_record.console) == 1
    error_message = "The given certificate must be used, and the record still created."
  }
}

run "no_domain_uses_the_cloudfront_domain" {
  command = plan

  assert {
    condition     = aws_cloudfront_distribution.this.viewer_certificate[0].cloudfront_default_certificate && length(aws_acm_certificate.console) == 0 && length(aws_route53_record.console) == 0
    error_message = "Without a domain, nothing for it must be created."
  }
}

run "a_domain_needs_a_certificate_or_a_zone" {
  command = plan

  variables {
    domain_name = "jobs.example.com"
  }

  expect_failures = [var.acm_certificate_arn]
}
