# Deployment

English | [日本語](deployment.ja.md)

How to deploy job-jockey to your own AWS accounts. This repository holds no organization-specific values (account IDs, IPs, domains, group names, job definitions, and so on). You keep them in a separate ops repository, which includes this repository as a submodule and deploys it from GitHub Actions. [examples/ops-repo](../examples/ops-repo) is a template of that repository.

## Overview

```
job-jockey/                 This repository (a submodule. Pin the commit; bump it via PR)
infra/envs/<env>/           Root module per environment (dev / stg / prd)
  main.tf                   A copy of infra/envs/example/main.tf, with the module source changed to
                            ../../../job-jockey/infra/modules/stack
  terraform.tfvars          A filled-in copy of infra/envs/example/terraform.tfvars.example
  .terraform.lock.hcl
  google-saml-metadata.xml  The IdP metadata of the Google Workspace SAML app (step 7)
config/                     Definitions of jobs / pipelines / notification targets / environments (docs/config.md)
.github/
  actions/setup/            Checks out the submodule and installs its tools and dependencies
  workflows/
    ci.yml                  Validates config/ and the Terraform roots on PRs and main
    config.yml              Comments jojo diff on PRs that change config/
    deploy.yml              Builds job-jockey/, applies Terraform, runs migrations, applies config/, uploads the console
```

A deployment runs in this order (`deploy.yml`):

1. `pnpm -C job-jockey build` builds the Lambda bundles (`job-jockey/apps/*/dist`, which Terraform zips) and the console.
2. `terraform apply` on `infra/envs/<env>`, with the state in the bucket that `infra/bootstrap` created (`job-jockey/<env>/terraform.tfstate`).
3. The `migrate` Lambda (output `migrate_function_name`) applies the database migrations.
4. `jojo apply` sends `config/` to the `config-apply` Lambda (output `config_apply_function_name`).
5. The console (`job-jockey/apps/web/dist`) is uploaded to the bucket `console_bucket`, and `index.html` is invalidated on the CloudFront distribution `distribution_id`. `config.json` in that bucket is written by Terraform, so the upload must neither overwrite nor delete it.

If nothing but `config/` changed since the environment's last successful deploy, `job-jockey/scripts/deploy-scope.sh` skips steps 1–3 and 5. Bumping the submodule deploys everything.

## Prerequisites

- An AWS account per environment (environments may share an account), and an administrator who can create IAM roles and policies in it, for `infra/bootstrap`.
- A region where Aurora DSQL is available (see the AWS list of services by region). Everything is created in that region, except the CloudFront WAF and certificate (always in us-east-1) and the Slack channel configurations of Amazon Q Developer in chat applications (in us-west-2, where its API is available; the configuration itself is global).
- A GitHub repository for the ops repository, where you can create environments, variables, and secrets.
- A Google Workspace administrator who can create a SAML app (for console logins).
- On the machine of the person setting up: [mise](https://mise.jdx.dev/) (it installs Node.js, pnpm, and Terraform from this repository's `mise.toml`), the AWS CLI with administrator credentials for the account, and `git`. `gh` is handy for steps 1 and 2.

## 1. Create the ops repository

```sh
git init <ops repo> && cd <ops repo>
git submodule add <URL of this repository> job-jockey
(cd job-jockey && mise install)
pnpm -C job-jockey install

# The workflows, the setup action, .gitignore and an environment file
cp -R job-jockey/examples/ops-repo/. .

# One root module per environment
mkdir -p infra/envs/dev
cp job-jockey/infra/envs/example/main.tf infra/envs/dev/
cp job-jockey/infra/envs/example/terraform.tfvars.example infra/envs/dev/terraform.tfvars
```

- In `infra/envs/dev/main.tf`, change the module source to `"../../../job-jockey/infra/modules/stack"` (the comment above it says so). Keep `main.tf` the same in every environment; `ci.yml` checks that. Put the differences in `terraform.tfvars`.
- Fill in the TODOs of `infra/envs/dev/terraform.tfvars` (region, account ID, allowed IPs, domain, group names, alarm destinations, and so on).
  - `region` is the region you will apply `infra/bootstrap` with.
  - `cognito_domain_prefix` must be unused in that region across all AWS accounts (it becomes `<prefix>.auth.<region>.amazoncognito.com`).
  - Leave `saml_metadata_file` unset until step 7.
  - For a custom domain, if the domain's Route 53 hosted zone is in the same account, set `domain_name` and `route53_zone_id`. An ACM certificate in us-east-1 (DNS validation) and a record pointing to CloudFront are created. If the zone is in another account, pass a us-east-1 certificate as `acm_certificate_arn` and create the record by hand.
- Fill in `config/envs/dev.yaml`: `AWS_REGION` and `AWS_ACCOUNT_ID` as in `terraform.tfvars`. Copy it to `stg.yaml` / `prd.yaml` (changing `metadata.name`) for other environments.
- Write the retention job (it archives and deletes old execution history; see docs/config.md). Without it, `jojo diff` / `jojo apply` fail.

  ```sh
  pnpm -C job-jockey jojo init --config-dir ../config      # writes config/jobs/job-jockey-retention.yaml
  pnpm -C job-jockey jojo validate --config-dir ../config
  ```

- `terraform -chdir=infra/envs/dev init -backend=false` writes `.terraform.lock.hcl`; commit it with the rest.
- The workflows check out the submodule repository at the pinned commit. If that repository is private, the default token cannot read it: create a read-only deploy key on it and store the private key as the ops repository's secret `JOB_JOCKEY_DEPLOY_KEY` (leave the secret unset for a public repository).

  ```sh
  ssh-keygen -t ed25519 -N "" -C job-jockey-deploy -f key
  gh repo deploy-key add key.pub -R <owner>/<this repository> -t <ops repo>
  gh secret set JOB_JOCKEY_DEPLOY_KEY -R <owner>/<ops repo> < key
  rm key key.pub
  ```

## 2. Apply infra/bootstrap (once per AWS account)

An administrator applies `infra/bootstrap`. This creates the tfstate bucket (`job-jockey-tfstate-<account id>`), the roles the ops repository's GitHub Actions assume through OIDC (for deploying, and for `jojo diff` on PRs), and the permissions boundary (`job-jockey-workload-boundary`) the stack's IAM roles carry. The deploy role is limited to the services the stack uses and can only create IAM roles under `/job-jockey/` with that boundary, so `infra/envs/<env>` passes it as `permissions_boundary` (already in `infra/envs/example`).

```sh
cd job-jockey/infra/bootstrap
terraform init
terraform workspace new <account id>    # one state per account; see below
terraform apply -var region=<region> -var 'envs=["dev"]' -var aws_account_id=<account id> \
  -var github_repository=<owner>/<ops repo>
```

- To put multiple environments in one account, list them all in `envs` and apply once (e.g. `-var 'envs=["stg","prd"]'`). Each environment's tfstate goes to `job-jockey/<env>/terraform.tfstate` in the same bucket.
- If the account already has a GitHub Actions OIDC provider (`EntityAlreadyExists`), add `-var use_existing_github_oidc_provider=true` to use it.
- If the ops repository's OIDC `sub` uses the immutable format, pass the `sub_claim_prefix` from `gh api repos/<owner>/<ops repo>/actions/oidc/customization/sub` to `-var github_subject_prefix=...`. Without it, deploys fail with `Not authorized to perform sts:AssumeRoleWithWebIdentity`.
- `region` defaults to `ap-northeast-1`. Pass the same region as `region` in `terraform.tfvars`.

**The state of `infra/bootstrap` is local.** It is `terraform.tfstate` (or `terraform.tfstate.d/<workspace>/` with workspaces) in the directory you applied from, and git ignores it. It is the only record of these resources, so:
- Keep one state per account. Applying for a second account over the first account's state would try to replace its resources (`allowed_account_ids` stops it, but the state is then of no use). Use a workspace per account as above, or a separate copy of the directory.
- Keep the state somewhere durable that only administrators can read, such as an encrypted shared storage, and restore it before the next apply. A submodule checkout is not enough: a fresh clone discards it.
- If it is lost, `terraform import` the resources again (the bucket, the roles `job-jockey-deploy` and `job-jockey-config-plan`, the policies `job-jockey-deploy` and `job-jockey/job-jockey-workload-boundary`, and the OIDC provider) before applying.

## 3. Configure GitHub

In the ops repository:

1. Create the environments `dev` / `stg` / `prd`. Add required reviewers to `stg` and `prd`; `deploy.yml` deploys them only by hand, after approval.
2. Set the variables from the outputs of `infra/bootstrap` (`terraform output`):

   | Variable | Where | Value |
   | -------- | ----- | ----- |
   | `AWS_DEPLOY_ROLE_ARN` | each environment | `deploy_role_arn` |
   | `TFSTATE_BUCKET` | each environment | `tfstate_bucket` |
   | `AWS_REGION` | the repository | `region` |
   | `AWS_CONFIG_PLAN_ROLE_ARN_DEV` / `_STG` / `_PRD` | the repository | `config_plan_role_arn` of the account of each environment. `config.yml` skips environments without it |

   The templates deploy every environment to one region. If an environment is in another region, also set `AWS_REGION` on that environment; `deploy.yml` then uses it, but `config.yml` still uses the repository's.
3. If the submodule repository is private, set the secret `JOB_JOCKEY_DEPLOY_KEY` (step 1).
4. Keep the workflow file name `deploy.yml` and its `run-name` (`deploy <env>`): `deploy-scope.sh` finds the last successful deploy of an environment by them.

## 4. Before the first deploy

Prepare these by hand in each environment's account and region. Terraform does not create them, and the deploy role cannot.

- **Slack webhooks for job notifications**: for each NotificationDestination in `config/notifications/`, create its Secrets Manager secret (the name in `webhookSecret`, starting with `job-jockey/`) with the webhook URL as the value. `jojo diff` / `jojo apply` fail while one is missing. Never commit webhook URLs.

  ```sh
  aws secretsmanager create-secret --region <region> --name job-jockey/slack/<name> --secret-string '<webhook URL>'
  ```

- **Slack channels for alarms** (only with `alarm_slack_channels`): in the Amazon Q Developer in chat applications console, authorize the Slack workspace once (this gives the `team_id`), and invite `@Amazon Q` to each channel.
- **Lambdas / Task Definitions of jobs**: the targets in `config/jobs/` must exist and carry the tag `job-jockey:managed=true` (docs/adding-a-job.md). You can start with only the retention job and add the rest later.

## 5. Deploy

Push to main: `deploy.yml` deploys `dev`. For `stg` and `prd`, run the `deploy` workflow by hand and choose the environment. The step summary shows the result of `jojo apply` and the console URL.

After the first deploy:
- Each address in `alarm_emails` receives a subscription confirmation from AWS Notifications. Alarms are not delivered there until it is confirmed.
- Nobody can log in to the console yet, because the user pool has no IdP until step 7. M2M clients work already.

## 6. Read the outputs

Steps 7 and 8 need outputs of `infra/envs/<env>`. Read them with credentials of the account:

```sh
terraform -chdir=infra/envs/dev init -backend-config=region=<region> \
  -backend-config=bucket=<tfstate_bucket> -backend-config=key=job-jockey/dev/terraform.tfstate
terraform -chdir=infra/envs/dev output saml_sp_settings
terraform -chdir=infra/envs/dev output -json m2m_clients
```

## 7. Connect Google Workspace

1. Create a SAML app in Google Workspace.
   - Set the ACS URL and Entity ID to the values of `saml_sp_settings`.
   - In the attribute mapping, send `email` (Primary email) and group membership (`groups`). Include the groups of `role_group_mapping` in `terraform.tfvars`.
   - Turn the app on for the users who need it.
2. Download the IdP metadata XML, put it in `infra/envs/<env>/` (e.g. `google-saml-metadata.xml`), set `saml_metadata_file` in `terraform.tfvars`, and deploy again.

Users whose groups match no role in `role_group_mapping` can log in but get 403 from every API.

## 8. Hand out M2M credentials

`m2m_clients` holds the client ID and secret of each client in `m2m_clients` of `terraform.tfvars`. Register them as secrets on the client side. A client gets an access token from `https://<cognito_domain_prefix>.auth.<region>.amazoncognito.com/oauth2/token` with `grant_type=client_credentials` and the scopes `job-jockey/read` / `job-jockey/execute`, and calls the API at `<console URL>/api/v1/...` from an IP in `allowed_cidrs` (the WAF blocks the rest), as in "Local development environment" in the README. The API is described in [packages/proto/doc/api.md](../packages/proto/doc/api.md).

## Updating job-jockey

Bump the submodule commit in a PR. Merging it deploys everything to `dev`.

Releases are tagged `vX.Y.Z` (see [CHANGELOG.md](../CHANGELOG.md) and the GitHub Releases), so pin the submodule to a release tag:

```sh
git -C job-jockey fetch --tags origin
git -C job-jockey checkout vX.Y.Z
git add job-jockey
```

To take unreleased changes, check out `origin/main` instead of a tag.

When `infra/envs/example/main.tf` changed, apply the same change to `infra/envs/<env>/main.tf` (only the module source differs), and compare `examples/ops-repo` with your workflows.
