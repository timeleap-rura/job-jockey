terraform {
  required_providers {
    aws = { source = "hashicorp/aws", version = "~> 6.0" }
  }
}

variable "name" {
  type = string
}

variable "vpc_id" {
  type = string
}

variable "vpc_cidr_block" {
  type = string
}

variable "subnet_ids" {
  type = list(string)
}

variable "source_dir" {
  type = string
}

variable "environment" {
  type = map(string)
}

variable "policy_jsons" {
  type    = list(string)
  default = []
}

module "function" {
  source       = "../lambda_function"
  name         = "${var.name}-api"
  source_dir   = var.source_dir
  environment  = var.environment
  policy_jsons = var.policy_jsons
  timeout      = 29
  memory_size  = 1024
}

# Reached only through the CloudFront VPC origin, whose ENIs live in this VPC.
resource "aws_security_group" "alb" {
  name        = "${var.name}-api-alb"
  description = "Internal API ALB"
  vpc_id      = var.vpc_id

  ingress {
    description = "HTTP from within the VPC (CloudFront VPC origin)"
    from_port   = 80
    to_port     = 80
    protocol    = "tcp"
    cidr_blocks = [var.vpc_cidr_block]
  }
}

resource "aws_lb" "this" {
  name                       = "${var.name}-api"
  internal                   = true
  load_balancer_type         = "application"
  security_groups            = [aws_security_group.alb.id]
  subnets                    = var.subnet_ids
  drop_invalid_header_fields = true
}

resource "aws_lb_target_group" "this" {
  name        = "${var.name}-api"
  target_type = "lambda"

  health_check {
    enabled  = true
    path     = "/api/v1/health"
    matcher  = "200"
    interval = 60
  }
}

resource "aws_lambda_permission" "alb" {
  statement_id  = "AllowALBInvoke"
  action        = "lambda:InvokeFunction"
  function_name = module.function.function_name
  principal     = "elasticloadbalancing.amazonaws.com"
  source_arn    = aws_lb_target_group.this.arn
}

resource "aws_lb_target_group_attachment" "this" {
  target_group_arn = aws_lb_target_group.this.arn
  target_id        = module.function.arn
  depends_on       = [aws_lambda_permission.alb]
}

resource "aws_lb_listener" "http" {
  load_balancer_arn = aws_lb.this.arn
  port              = 80
  protocol          = "HTTP"

  default_action {
    type = "fixed-response"
    fixed_response {
      content_type = "application/json"
      message_body = jsonencode({ error = { message = "not found" } })
      status_code  = "404"
    }
  }
}

resource "aws_lb_listener_rule" "api" {
  listener_arn = aws_lb_listener.http.arn
  priority     = 10

  action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.this.arn
  }

  condition {
    path_pattern {
      values = ["/api/*"]
    }
  }
}

output "alb_arn" {
  value = aws_lb.this.arn
}

output "alb_dns_name" {
  value = aws_lb.this.dns_name
}

output "function_name" {
  value = module.function.function_name
}

output "environment" {
  value = module.function.environment
}

output "policy_jsons" {
  value = module.function.policy_jsons
}

# For CloudWatch metrics (the observability module).
output "alb_arn_suffix" {
  value = aws_lb.this.arn_suffix
}

output "target_group_arn_suffix" {
  value = aws_lb_target_group.this.arn_suffix
}
