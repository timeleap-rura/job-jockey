env            = "dev"
aws_account_id = "000000000000" # TODO: dev account ID
vpc_cidr_block = "10.40.0.0/16"

# TODO: office and VPN (WireGuard) egress IPs
allowed_cidrs = ["192.0.2.0/32"]

# TODO: custom domain (ACM certificate must be in us-east-1). Omit to use *.cloudfront.net.
# domain_name         = "jobs.dev.example.com"
# acm_certificate_arn = "arn:aws:acm:us-east-1:000000000000:certificate/..."

extra_app_origins     = ["http://localhost:5173"]
cognito_domain_prefix = "job-scheduler-dev" # TODO: must be globally unique per region

# TODO: set after creating the Google Workspace SAML app (see `terraform output saml_sp_settings`).
# saml_metadata_file = "google-saml-metadata.xml"

# TODO: Google Workspace group names
role_group_mapping = {
  operator = ["job-scheduler-operators"]
  viewer   = ["engineering"]
}

m2m_clients = {
  github-actions = ["read", "execute"]
}

database = {
  min_capacity        = 0 # auto-pause
  max_capacity        = 2
  deletion_protection = false
}

# CloudWatch alarms of the system (infra/modules/observability). TODO: the operators.
alarm_emails = []
