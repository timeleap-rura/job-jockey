# job-jockey

English | [日本語](README.ja.md)

A job scheduler on AWS for use within an organization. It runs Lambda / ECS Fargate jobs with EventBridge Scheduler + Step Functions. See [docs/design.md](docs/design.md) for the design, [docs/config.md](docs/config.md) for how to write config files, and [docs/adding-a-job.md](docs/adding-a-job.md) for how to add a job. Job definitions and per-environment values live in the ops repository of the organization that deploys it (see "Deployment").

The English documents (this README and `docs/*.md`) are canonical. Each has a Japanese translation next to it (`*.ja.md`); change both together. `pnpm lint` checks that every document has its pair and that their headings match (`scripts/check-docs.mjs`).

## Layout

```
apps/api        Hono API (CloudFront → Function URL → Lambda)
apps/web        React console (S3 + CloudFront)
apps/workers    Lambdas: Cognito triggers, DB migrations, config-apply, reconciler, job-runner steps, orchestrator, pipeline-starter, retention, and others
apps/jojo       CLI to validate / diff / apply config files
packages/core   Shared domain logic, Drizzle schema, migrations, config validation and apply, job execution, ports and AWS adapters
packages/local-stack  Mock IdP, local routing, and sample config for local development and e2e
infra/          Terraform (bootstrap / modules / envs/{example,local})
```

## Development

Tool versions are pinned with [mise](https://mise.jdx.dev/).

```sh
mise install
pnpm install
pnpm lint && pnpm typecheck && pnpm test   # lint also checks the per-function complexity limits (docs/complexity.md)
pnpm build      # Lambda bundles (apps/*/dist) and the console build
```

### Local development environment

You can develop entirely on your machine, without an AWS account. All you need is Docker and Terraform, which mise installs.

```sh
pnpm dev        # open http://localhost:5173
pnpm dev:down   # stop PostgreSQL and MiniStack (DB data stays in the volume)
```

`pnpm dev` starts the following together.

| Role | Local | On AWS |
| ---- | ----- | ------ |
| Console | Vite (`:5173`, HMR) | S3 + CloudFront |
| API | `packages/local-stack` (`:8787`). Restarts automatically when `apps/api` changes | Function URL → Lambda |
| Auth | Mock OIDC provider (`:4174`). Anyone can log in immediately | Cognito + Google Workspace SAML |
| DB | PostgreSQL 16 in Docker (`:54329`). Migrations are applied on startup | Aurora DSQL |
| AWS | [MiniStack](https://github.com/ministackorg/ministack) in Docker (`:45660`). `infra/envs/local` is applied with Terraform | EventBridge Scheduler, etc. |
| Config | Applies the sample config in `packages/local-stack/config` | `config/` |
- The console (`http://localhost:5173`) shows job and pipeline lists and details, manual runs, execution history, pipeline run graphs and reruns, logs, and audit logs (the list of screens is in docs/design.md §4).
- local-stack receives Slack notifications (the sample job `extract` notifies `local-alerts` when it fails). You can see what arrived in the local-stack log (`Slack ...`) and with `curl -s localhost:8787/__dev/slack`.
- Vite proxies `/api`, `/config.json`, and `/__dev` to local-stack, so everything runs on the same origin, as with CloudFront.
- The mock IdP's signing key and the logged-in user are saved in `packages/local-stack/.state/`. Logins survive API restarts.
- You can switch the logged-in user and role. After switching, log out for the change to take effect.

  ```sh
  pnpm dev:user alice viewer      # as viewer
  pnpm dev:user bob operator      # as operator
  pnpm dev:user carol             # no role (every API call returns 403)
  ```

- You can also call the API as an M2M client. The API is defined in `packages/proto/proto` (protobuf). With `Accept: application/x-protobuf` it responds in binary; otherwise, as with curl, it responds in protobuf's JSON format (enums are names like `EXECUTION_STATUS_SUCCEEDED`, and single-item responses are wrapped, as in `{"execution": {...}}`). From TypeScript, call it with `createClient` from `@job-jockey/proto`. The list of endpoints and messages is in [packages/proto/doc/api.md](packages/proto/doc/api.md).

  ```sh
  token=$(curl -s localhost:4174/token -d grant_type=client_credentials -d client_id=local-m2m \
    -d scope="job-jockey/read job-jockey/execute" | jq -r .access_token)
  curl -s localhost:5173/api/v1/me -H "authorization: Bearer $token"
  ```

- Jobs actually run on the job-runner state machine in MiniStack (the sample job `extract` runs every 5 minutes). To run one manually:

  ```sh
  curl -s localhost:5173/api/v1/jobs/extract/runs -H "authorization: Bearer $token" \
    -H 'content-type: application/json' -d '{"input": {"sleepSeconds": 10}}'   # sleepSeconds / fail are for the sample job
  curl -s localhost:5173/api/v1/executions/<id> -H "authorization: Bearer $token"
  curl -s localhost:5173/api/v1/executions/<id>/logs -H "authorization: Bearer $token"
  curl -s -X POST localhost:5173/api/v1/executions/<id>/stop -H "authorization: Bearer $token"
  ```

- Pipelines run the same way (in the sample `sample-etl`, two `extract` nodes fan in to `load`).

  ```sh
  curl -s localhost:5173/api/v1/pipelines/sample-etl/runs -H "authorization: Bearer $token" \
    -H 'content-type: application/json' -d '{"input": {"sleepSeconds": 5}}'
  curl -s localhost:5173/api/v1/pipeline-runs/<id> -H "authorization: Bearer $token"      # state of each node
  curl -s -X POST localhost:5173/api/v1/pipeline-runs/<id>/stop -H "authorization: Bearer $token"
  ```

- The job-runner and pipeline Lambdas (`runner-steps`, `orchestrator`, and `pipeline-starter` in `apps/workers`) run inside MiniStack. After changing them, rebuild and redeploy with `pnpm dev:infra` (`pnpm dev` also does this first).
- Config is applied by running `jojo` against the local environment. Schedules are registered in the Scheduler on MiniStack.

  ```sh
  pnpm dev:apply                              # apply the sample config (pnpm dev also runs this first)
  pnpm dev:jojo diff                          # show the diff only
  ```

- Archiving old execution history (the retention Lambda, docs/design.md §2.8) does not run on a schedule locally. `pnpm dev:retention` runs the same process on the spot: it writes to the MiniStack bucket `job-jockey-local-archive`, then deletes from the DB. Change the periods with `EXECUTION_RETENTION_DAYS` (default 180) and `IDEMPOTENCY_KEY_RETENTION_DAYS` (default 7).
- Access MiniStack with the AWS CLI: `AWS_ACCESS_KEY_ID=test AWS_SECRET_ACCESS_KEY=test aws --endpoint-url http://localhost:45660 --region ap-northeast-1 scheduler list-schedules --group-name job-jockey-local`
- Access the DB with `psql postgres://job_jockey:job_jockey@localhost:54329/job_jockey`.
- To use the API and Cognito of a deployed environment, run `API_ORIGIN=https://<console domain> pnpm --filter @job-jockey/web dev`. That environment's Cognito must allow `http://localhost:5173` as a callback (`extra_app_origins` in `infra/envs/example/terraform.tfvars.example`).

#### Adding an ECS job

ECS jobs do not run locally (item 5 in docs/design.md §2.9). You can still try applying the config and viewing the job in the console.

`jojo` checks that the cluster and Task Definition exist in MiniStack. MiniStack loses its state when it restarts, so define them in `infra/envs/local/main.tf` instead of creating them by hand with the CLI. That way they are recreated on every `pnpm dev` (`pnpm dev:infra`).
1. Add a cluster, role, and Task Definition to `infra/envs/local/main.tf`. Put the role under the `/job-jockey/` path, and tag the Task Definition with `job-jockey:managed=true` (the same conditions as in docs/adding-a-job.md).

   ```hcl
   resource "aws_ecs_cluster" "jobs" {
     name = "jobs"
   }

   resource "aws_iam_role" "sample_ecs_task" {
     name = "sample-ecs-task"
     path = "/job-jockey/"
     assume_role_policy = jsonencode({
       Version   = "2012-10-17"
       Statement = [{ Effect = "Allow", Action = "sts:AssumeRole", Principal = { Service = "ecs-tasks.amazonaws.com" } }]
     })
   }

   resource "aws_cloudwatch_log_group" "sample_ecs_job" {
     name = "/ecs/sample-ecs-job"
   }

   resource "aws_ecs_task_definition" "sample_ecs_job" {
     family                   = "sample-ecs-job"
     requires_compatibilities = ["FARGATE"]
     network_mode             = "awsvpc"
     cpu                      = "256"
     memory                   = "512"
     task_role_arn            = aws_iam_role.sample_ecs_task.arn
     execution_role_arn       = aws_iam_role.sample_ecs_task.arn
     container_definitions = jsonencode([{
       name      = "main"
       image     = "public.ecr.aws/docker/library/alpine:3.22"
       essential = true
       command   = ["sh", "-c", "echo \"input: $JOB_INPUT\""]
       logConfiguration = {
         logDriver = "awslogs"
         options = {
           awslogs-group         = aws_cloudwatch_log_group.sample_ecs_job.name
           awslogs-region        = "ap-northeast-1"
           awslogs-stream-prefix = "sample"
         }
       }
     }])
     tags = { "job-jockey:managed" = "true" }
   }
   ```

2. Write `packages/local-stack/config/jobs/sample-ecs.yaml`.

   ```yaml
   apiVersion: job-jockey/v1
   kind: Job
   metadata:
     name: sample-ecs
     ownerTeam: platform
     description: Sample ECS job (registered only; not run locally)
   spec:
     runner: ecs
     target:
       clusterArn: arn:aws:ecs:ap-northeast-1:${AWS_ACCOUNT_ID}:cluster/jobs
       # No revision. Revisions restart from 1 when MiniStack restarts.
       taskDefinitionArn: arn:aws:ecs:ap-northeast-1:${AWS_ACCOUNT_ID}:task-definition/sample-ecs-job
       containerName: main
       subnets: [subnet-00000000] # Not used by MiniStack, but must pass format validation
       securityGroups: [sg-00000000]
     timeoutSeconds: 600
     manualRun:
       overridable: [input]
   ```

3. Apply with `pnpm dev:infra && pnpm dev:apply`. Restarting `pnpm dev` also works.

If you add only the YAML and skip step 1, `pnpm dev:apply` and the e2e config apply fail with `... does not exist`.

To actually run containers, mount the Docker socket into MiniStack (write `services.ministack.volumes: ["/var/run/docker.sock:/var/run/docker.sock"]` in `compose.override.yaml`). This lets the emulator control the host's Docker. `ecs:runTask.sync` on MiniStack is also unverified, so do this only for temporary local experiments, and do not commit it to the repository.

### Tests

| Kind | Command | Contents |
| ---- | ------- | -------- |
| Unit | `pnpm test` | In each package's `test/`. Vitest collects coverage and fails below the thresholds (lines / functions / statements 90%, branches 85%). AWS is replaced by in-memory port implementations (`@job-jockey/core/testing`), and the DB by PGlite (in-process PostgreSQL) |
| e2e | `pnpm test:e2e` | `e2e/`. Builds, then runs the breakdown below. Requires Docker, Terraform, and Playwright's Chromium (`pnpm --filter @job-jockey/e2e exec playwright install chromium`) |
| e2e (dev environment) | `pnpm --filter @job-jockey/e2e e2e:dev` | Runs the same browser e2e against the `pnpm dev` environment. Uses it if it is running, and starts it if not |
| Terraform | `pnpm test:infra` | `infra/modules/*/tests/`. Runs `terraform test` with mock providers, so no AWS credentials are needed |

e2e breakdown:
- **browser** (Playwright): `e2e/support/stack.ts` starts the following locally, and checks end to end from the browser: login, deep links, permission errors, re-login on session expiry, logout, M2M authorization, manual job runs, logs, and stops from the API, manual pipeline runs, and the console screens (from a manual job run with overrides through to its logs, stopping, the pipeline run graph, and viewer restrictions).
  - A mock OIDC provider in place of Cognito
  - A server in place of CloudFront (routes `/api/*` to the Hono app and everything else to the built console)
  - Fresh Docker containers of the same PostgreSQL and MiniStack as `pnpm dev` (with `infra/envs/local` and the sample config applied)
- **integration / migrations**: Applies the migrations bundled with the Lambda to PostgreSQL 16 in Docker (the version Aurora DSQL is compatible with), and checks constraints and retries of conflicting transactions.
- **integration / bundles**: Loads the built Lambda bundles that Terraform zips, and invokes them with Function URL / Cognito-style events.
- **integration / aws-adapters**: Runs the AWS adapters (the AWS implementations of the ports) against MiniStack. These are the parts that unit tests replace with in-memory implementations.
- **integration / config-sync**: Runs the config-apply / config-plan / reconciler bundles and the `jojo` CLI against PostgreSQL and MiniStack with `infra/envs/local` applied.
- **integration / job-runner**: In the same environment, checks that a job run manually from the API runs on job-runner (the `runner-steps` bundle inside MiniStack) and that results, retries, stops, concurrency skips, and logs are recorded. Also checks starts from schedules, the orchestrator via status change events, and corrections by the reconciler.
- **integration / job-runner** (continued): An execution waiting under the queue policy runs once a slot frees up. Failure and long_running notifications reach the stand-in for Slack via SQS and the notifier inside MiniStack.
- **integration / pipelines**: In the same environment, checks that a pipeline run runs nodes in fan-out / fan-in order (the orchestrator inside MiniStack starts downstream nodes), failure propagation by `triggerRule` and `one_failed`, stops, starts from schedules (pipeline-starter), timeouts by the reconciler, that downstream nodes start only once even when advanced concurrently (row locks), and reruns from failed nodes.
- **integration / retention**: Runs the retention bundle against PostgreSQL and MiniStack, and checks that old executions and pipeline runs are written to S3 and then deleted, and that old Idempotency-Keys are deleted.

Not reproducible locally and not covered:
- Behavior specific to Aurora DSQL (OCC conflicts, asynchronous index creation, IAM authentication. Unit tests cover the SQL conversion for DSQL and the detection of unsupported syntax)
- Job timeouts (MiniStack does not honor `TimeoutSecondsPath`. Unit tests cover how they are recorded)
- Running ECS jobs (the Docker socket is not passed to MiniStack. Unit tests cover them)
- Differences between MiniStack and AWS (the table in docs/design.md §2.9)
- Real Cognito / Google SAML
- Real signature verification by CloudFront / WAF / OAC (local-stack reproduces the viewer request function and the `x-amz-content-sha256` check)
- Real posts to Slack (checked up to local-stack's receiver)
- CloudWatch alarms and dashboards (Terraform tests check only the configuration)

These are checked in a real environment after deployment.

Generate a migration after changing the schema.

```sh
pnpm --filter @job-jockey/core db:generate --name <change>
```

To apply it only to the local DB, use `pnpm dev:migrate`.

## Deployment

This repository holds no organization-specific values (account IDs, IPs, domains, group names, job definitions, and so on). The deploying organization creates a separate ops repository that includes this repository as a submodule.

```
job-jockey/                 This repository (a submodule. Pin the commit; bump it via PR)
infra/envs/<env>/           Root module per environment. Copy infra/envs/example and set the module source to
  main.tf                   ../../../job-jockey/infra/modules/stack
  terraform.tfvars          A filled-in copy of infra/envs/example/terraform.tfvars.example
  .terraform.lock.hcl
config/                     Definitions of jobs / pipelines / notification targets / environments (docs/config.md)
.github/workflows/
  deploy.yml                Builds job-jockey/, applies Terraform, then runs migrations and jojo apply
  config.yml                Comments jojo diff on PRs that change config/
```

- Run the build and `jojo` inside `job-jockey/` (`pnpm -C job-jockey build`, `pnpm -C job-jockey jojo apply --config-dir ../config ...`). Terraform reads the bundles in `job-jockey/apps/*/dist`.
- The deploy workflow uses `job-jockey/scripts/deploy-scope.sh` to only apply config when nothing but `config/` has changed since the last deployment. Bumping the submodule commit deploys everything.
- If this repository is private, register a read-only deploy key and store its private key as a secret in the ops repository, so the ops repository's workflows can fetch the submodule.

### Setting up an environment (once per AWS account)

1. An administrator applies `infra/bootstrap`. This creates the tfstate bucket, the OIDC role for the ops repository's GitHub Actions, and the permissions boundary (`job-jockey-workload-boundary`) the stack's IAM roles carry. The deploy role is limited to the services the stack uses and can only create IAM roles under `/job-jockey/` with that boundary, so `infra/envs/<env>` must pass it as `permissions_boundary` (see `infra/envs/example`). To put multiple environments in one account, list them all in `envs` and apply once (e.g. `-var 'envs=["dev","stg","prd"]'`). The tfstate is split per environment into `job-jockey/<env>/terraform.tfstate`. If the account already has a GitHub Actions OIDC provider (`EntityAlreadyExists`), add `-var use_existing_github_oidc_provider=true` to use it. If the ops repository's OIDC `sub` uses the immutable format, pass the `sub_claim_prefix` from `gh api repos/<owner>/<ops repo>/actions/oidc/customization/sub` to `-var github_subject_prefix=...` (without it, deploy fails with `Not authorized to perform sts:AssumeRoleWithWebIdentity`).

   ```sh
   cd infra/bootstrap
   terraform init
   terraform apply -var 'envs=["dev"]' -var aws_account_id=<account id> -var github_repository=<owner>/<ops repo>
   ```

2. Create GitHub environments (`dev` / `stg` / `prd`) in the ops repository, and set the variables `AWS_DEPLOY_ROLE_ARN` and `TFSTATE_BUCKET` to the bootstrap outputs. Add required reviewers to `stg` and `prd`.
   - Set the ops repository variables `AWS_CONFIG_PLAN_ROLE_ARN_DEV` / `_STG` / `_PRD` to the output `config_plan_role_arn`. These are used to comment `jojo diff` on PRs. Environments without them are skipped.
3. Fill in `infra/envs/<env>/terraform.tfvars` and `config/envs/<env>.yaml` in the ops repository (account ID, allowed IPs, domain, group names, alarm destinations, and so on).
   - For a custom domain, if the domain's Route 53 hosted zone is in the same account, set `domain_name` and `route53_zone_id`. An ACM certificate in us-east-1 (DNS validation) and a record pointing to CloudFront are created. If the zone is in another account, pass a us-east-1 certificate as `acm_certificate_arn` and create the record by hand.
   - Run `pnpm -C job-jockey jojo init --config-dir ../config` at the root of the ops repository, and commit the generated `config/jobs/job-jockey-retention.yaml` (the retention job that cleans up old execution history; see docs/config.md). Without it, `jojo diff` / `jojo apply` fail.
4. Deploy. `dev` deploys automatically on push to main in the ops repository; for `stg` and `prd`, run the `deploy` workflow manually. `config/` is applied at the end of the deployment.
5. Create a SAML app in Google Workspace.
   - Set the ACS URL and Entity ID to the values from `terraform output saml_sp_settings`.
   - In the attribute mapping, send `email` (Primary email) and group membership (`groups`).
   - Put the IdP metadata XML in `infra/envs/<env>/` in the ops repository, set `saml_metadata_file`, and redeploy.
6. Get the M2M client credentials with `terraform output -json m2m_clients`, and register them as secrets on the client side.

## License

[MIT](LICENSE)
