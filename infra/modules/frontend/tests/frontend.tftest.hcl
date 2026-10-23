mock_provider "aws" {
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{}" }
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
}

variables {
  name             = "job-scheduler-test"
  api_alb_arn      = "arn:aws:elasticloadbalancing:ap-northeast-1:000000000000:loadbalancer/app/api/0123"
  api_alb_dns_name = "internal-api.ap-northeast-1.elb.amazonaws.com"
  allowed_cidrs    = ["192.0.2.10/32", "198.51.100.0/24"]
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
    error_message = "/api/* must go to the VPC origin."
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
    condition     = one([for o in aws_cloudfront_distribution.this.origin : length(o.vpc_origin_config) if o.origin_id == "api"]) == 1
    error_message = "The API origin must be a VPC origin."
  }
}

run "spa_rewrite_keeps_asset_paths" {
  command = plan

  assert {
    condition     = strcontains(aws_cloudfront_function.spa_rewrite.code, "includes(\".\")")
    error_message = "The SPA rewrite must leave file paths alone."
  }
}
