# Job Jockey Design Document (Draft)

English | [日本語](design.ja.md)

A job scheduler on AWS for engineers in an organization. From the management console and the API, users can view jobs and pipelines, run them manually, and view execution history and logs. Job, schedule, and pipeline definitions are managed declaratively in config files in this repository.

## 1. Decisions

| Item                          | Decision |
| ----------------------------- | -------- |
| Region                        | One region per environment, chosen with `region` (default ap-northeast-1; [deployment.md](deployment.md)). CloudFront's WAF and certificate are in us-east-1 |
| Network                       | CloudFront (restricted by WAF to allowed IPs, such as office or VPN egress IPs) → `/*` goes to S3, `/api/*` goes to a Lambda Function URL with OAC → API Lambda |
| IdP                           | Google Workspace federated into a Cognito User Pool via SAML |
| Programmatic API use          | Yes. Cognito client credentials (M2M) |
| CI                            | GitHub Actions. Jobs that call the API go through a VPN or similar and reach CloudFront from an egress IP allowed by WAF |
| Job registration              | Each team registers the ARN of the Lambda / ECS Task Definition it deployed in a config file in this repository |
| Changes from console / API    | No persistent changes (read-only). Only one-shot overrides on a manual run (input etc.) are allowed, and they are not saved to the definition. A disabled schedule whose config allows it can be activated for a limited time, which does not change the definition either (§4) |
| Accounts                      | Jobs live in the same AWS account. Each environment (dev / stg / prd) has its own AWS account |
| Scale                         | Start with a minimal setup |
| Concurrency control           | Per job |
| Dependencies                  | Defined as pipelines (DAG). Supports fan-out and fan-in |
| Notifications                 | Slack Incoming Webhook. Destination set per job / pipeline |
| Logs                          | Job logs can be viewed from the console and the API |
| IaC                           | Terraform |
| API                           | TypeScript + Hono |
| DB                            | Aurora DSQL. Connected with node-postgres + IAM authentication (§2.8) |
| Reproducing AWS locally       | Hybrid. AWS calls are hidden behind ports (interfaces); locally, the AWS implementations are pointed at MiniStack (MIT) (§2.9) |

## 2. Architecture

```
[Browser / GitHub Actions(VPN)]       ─▶ CloudFront + WAF(IP allowlist) ─┬─ /*     ─▶ S3 (React SPA, OAC)
                                                                         └─ /api/* ─▶ Function URL (OAC) ─────▶ API Lambda (Hono)
                                                                                                                │
 Cognito User Pool ◀─ SAML ─ Google Workspace                 JWT verification (aws-jwt-verify) ◀───────────────┤
   ├ App client (SPA, PKCE)                                                                                     ├─▶ Aurora DSQL (node-postgres + IAM auth)
   └ App client (M2M, client credentials, scopes)                                                               ├─▶ Step Functions (StartExecution / StopExecution)
                                                                                                                ├─▶ CloudWatch Logs (fetch job logs)
                                                                                                                └─▶ EventBridge Scheduler (UpdateSchedule, schedule activations)

GitHub Actions ─(OIDC/IAM)─▶ config-apply Lambda ─▶ DSQL / EventBridge Scheduler   (applies config; no VPN needed)

EventBridge Scheduler ─▶ Step Functions (Standard) "job-runner"       (single job runs)
                     └─▶ pipeline-starter Lambda                       (pipeline runs; nodes run on job-runner)

job-runner: Prepare ─▶ (Choice) ─┬─▶ lambda:invoke    ─┬─▶ FinishAttempt ──┬─▶ succeed
                                 └─▶ ecs:runTask.sync ─┘                   ├─▶ Wait ─▶ (back to Choice to retry)
                                                                           └─▶ fail

Step Functions Execution Status Change ─▶ EventBridge Rule ─▶ orchestrator Lambda
                                                                 ├─▶ DSQL (final status)
                                                                 ├─▶ start downstream pipeline nodes (fan-in evaluation)
                                                                 └─▶ SQS ─▶ notifier Lambda ─▶ Slack Incoming Webhook

reconciler Lambda (periodic): detects and repairs drift between the DB and EventBridge Scheduler, corrects missed events
```

### 2.1 Network / authentication

- CloudFront sends `/api/*` over HTTPS to the API Lambda's Function URL (`AuthType=AWS_IAM`). Origin Access Control (OAC) signs the request with SigV4, and the Lambda resource policy allows calls only from this distribution (`lambda:InvokeFunctionUrl`, and `lambda:InvokeFunction` via the Function URL). Calling the Function URL directly returns 403, so CloudFront (and WAF) is the only entry point. The SPA and the API share one origin, so CORS is not needed.
- OAC puts its signature in the `Authorization` header, overwriting the caller's Bearer token. So a viewer request CloudFront Function on `/api/*` (`infra/modules/frontend/api-request.js`) moves the token to `X-Forwarded-Authorization`, and the API reads that instead. Only this function can set the header; it drops `X-Forwarded-Authorization` from requests that have no `Authorization` (the API verifies the token, so spoofing it grants nothing).
- CloudFront cannot compute the body hash, so `POST` clients send the body's SHA-256 (hex) in `x-amz-content-sha256`. If it is missing or does not match, the Function URL returns 403. The generated client (`createClient` in `packages/proto`) adds it automatically.
- There is no VPC. Lambdas run outside a VPC and go directly to AWS APIs (Step Functions, Logs, etc.) and the public Aurora DSQL endpoint, so no NAT Gateway or VPC Endpoint is needed either. This used to be CloudFront VPC Origin → Internal ALB → Lambda; it moved to Function URL + OAC to drop the fixed cost of the ALB and the VPC / Internet Gateway.
- WAF: allows an IP set of permitted egress IPs (office, VPN, etc., set by the deploying organization in `allowed_cidrs` in tfvars) and blocks everything else. Managed rules (Common / KnownBadInputs) are attached too.
- Human authentication: Cognito Managed Login → Google Workspace SAML. A Pre Token Generation trigger turns the SAML group membership attribute into a `roles` claim.
  - Roles: `operator` (manual runs, stops, schedule activations) / `viewer`. Definitions change through PRs, so no admin role is needed.
- Machine authentication: a Cognito resource server is created, and M2M clients with scopes (`read`, `execute`) are issued by Terraform. Callers cache the token until it expires (Cognito M2M charges per token issued).
- The API Lambda verifies the JWT in Hono middleware and authorizes by the user's `roles` / the client's `scope`.

### 2.2 Access from GitHub Actions

- **Applying config (apply)**: no VPN. The workflow assumes an IAM role via OIDC and invokes the `config-apply` Lambda directly. It does not go through CloudFront, so WAF does not apply and no M2M token is needed.
- **Workflows that call the API** (manual runs from other repositories, etc.): they must reach CloudFront from an egress IP allowed by WAF. For example, join the VPN with WireGuard and use the VPN's egress IP.
  - With WireGuard, a peer is identified by its public key. If jobs running in parallel share the same key, they fight over the endpoint and the connection becomes unstable. Avoid this in one of two ways:
    - (a) Serialize jobs that use the same peer with a `concurrency` group
    - (b) Prepare multiple peers and assign them with a matrix or similar
  - Keep the private key in a GitHub Environments secret with a protection rule.
  - A mechanism that issues ephemeral keys (Tailscale, etc.) may be worth considering in the future.
- Terraform plan / apply only calls AWS APIs, so no VPN is needed. DB migrations do not need it either, since the `migrate` Lambda connects to DSQL with IAM authentication (§2.8).

### 2.3 Running jobs (Step Functions)

- There is a single generic `job-runner` state machine (Standard Workflow), not one per job. The definition is `infra/modules/runner/job-runner.asl.json`.
- Input: from a schedule, `{ trigger: "scheduled", jobId, scheduleId, scheduledAt }`. Manual runs (and pipeline nodes) first create an `executions` row as `PENDING` and pass `{ trigger: "manual" | "pipeline", executionId }`. The execution name is the execution's id (an execution with the same name cannot be created for 90 days, which prevents double starts; if the starter crashes right after, the reconciler can still work out the ARN).
- `Prepare` (Lambda `runner-steps`): resolves the job definition from the DB, layers the schedule's `input` on top or replaces it with the manual-run override, evaluates the concurrency policy (§2.4), and sets the `executions` row to `RUNNING` (or `SKIPPED`). The definition actually used is saved in `job_snapshot`. Retries of this step by Step Functions give the same result (if an execution with the same execution ARN exists, it is returned).
- `Run`: `lambda:invoke` or `ecs:runTask.sync`, depending on the runner. The timeout comes from the definition via `TimeoutSecondsPath`.
  - The Lambda receives `{ input, context: { executionId, jobName, trigger, scheduledAt, attempt, pipelineRunId, nodeId, traceparent } }` (`pipelineRunId` and `nodeId` are set only for pipeline nodes; for `traceparent` see §2.11).
  - ECS receives them as environment variables (`JOB_INPUT`, `TRACEPARENT`, etc.), and the task's `group` is set to `job-jockey:<execution id>` (so running tasks can be found to fetch logs). The Step Functions ECS integration does not accept `startedBy`, so `group` is used. A non-zero exit code is a failure.
- `FinishAttempt` (Lambda `runner-steps`): records the attempt's result (output on success, error on failure, and the Lambda RequestId / ECS task ARN for finding logs) in `executions.attempts`, and decides between success, retry, and failure. Retry count and interval differ per job, so they are decided here instead of in the state machine's `Retry`; the state machine waits in `Wait` and goes back to `Run`.
- Final status: success, failure, and timeout are recorded by `FinishAttempt`. Stops (`ABORTED`), timeouts of the state machine itself, and failures outside the steps (e.g. `Prepare` failed) are recorded by the orchestrator, which receives **Execution Status Change events**. Neither overwrites an execution that is already final. The reconciler corrects missed events with `DescribeExecution`.
- Stop: the API calls `StopExecution` and records the result right away (it does not wait for the event). Who stopped it is kept in `error.cause`.
- Permission boundary: the Step Functions role can only start Lambdas / Task Definitions tagged `job-jockey:managed=true`. `iam:PassRole` is limited to roles under the path `/job-jockey/`, and this system's own roles (`/job-jockey/system/`) are explicitly denied. The same checks (the tag, and the paths of the Task Definition's task role and execution role) also run at plan / apply time.

### 2.4 Concurrency control (per job)

```yaml
concurrency:
  policy: allow | skip | queue
  max: 1
  maxWaitSeconds: 3600 # queue only. Default 3600
```

- `Prepare` takes `SELECT ... FOR UPDATE` (a lock on the job row) and counts running (`RUNNING`) executions. Executions that start at the same time also count each other.
- `allow`: always runs (`max` is ignored).
- `skip`: if `max` or more are running, the execution is recorded as `SKIPPED` and ends normally.
- `queue`: if there is no free slot, the execution stays `PENDING`, `queued_at` is recorded, and it goes through `Queued` (Wait, 20 seconds) back to `Prepare`. `Prepare` always reads `$$.Execution.Input`, so it decides on the same input however many times it loops.
  - Free slots go to the longest-waiting first (it runs only when the number of waiting executions with an earlier `queued_at` + the number running < `max`).
  - If no slot frees up within `maxWaitSeconds`, it becomes `SKIPPED` (`QueueTimeout`). Time spent waiting does not count toward the job's `timeoutSeconds`.
- Pipelines have the same setting (per pipeline run; pipeline-starter / the API lock the `pipelines` row and count running runs). Each node's execution is also subject to its job's setting (a node skipped by the job's `skip` is `SKIPPED`).
  - Pipeline `queue`: if there is no free slot, the run is recorded as `PENDING` (no `started_at`). Each time a run ends (success, failure, stop, timeout), under the lock on the same `pipelines` row, the oldest runs are set to `RUNNING`, as many as there are free slots, and their nodes are started. Runs past `maxWaitSeconds` become `SKIPPED`. The reconciler picks up anything missed. Waiting runs can be stopped.

### 2.5 Pipelines (dependencies, fan-out / fan-in)

Dependencies are defined as pipelines (DAG). Single job definitions do not declare dependencies.

```yaml
apiVersion: job-jockey/v1
kind: Pipeline
metadata:
  name: nightly-sales
spec:
  schedules:
    - name: nightly
      cron: "0 2 * * ? *"
      timezone: Asia/Tokyo
  concurrency: { policy: skip, max: 1 }
  timeoutSeconds: 7200
  nodes:
    - id: ingest-pos
      job: ingest-pos
    - id: ingest-ec
      job: ingest-ec
    - id: aggregate
      job: aggregate-sales
      dependsOn: [ingest-pos, ingest-ec] # fan-in
      triggerRule: all_success # all_success (default) | all_done | one_failed
      input: { mode: full }
    - id: report
      job: daily-report
      dependsOn: [aggregate]
    - id: alert-on-failure
      job: notify-oncall
      dependsOn: [aggregate]
      triggerRule: one_failed
  notifications:
    - on: [failure, timeout]
      destination: data-platform-alerts
```

**Execution model: a state machine in the DB + event-driven**

An arbitrary DAG does not map cleanly onto Step Functions Parallel / Map, so per-node state is kept in the DB. Each node's execution is handed to `job-runner` (`packages/core/src/pipelines/`).
1. **Start**: from a schedule, EventBridge Scheduler invokes the `pipeline-starter` Lambda with `{ trigger: "scheduled", pipelineId, scheduleId, scheduledAt }`. For manual runs, the API does the same. It locks the `pipelines` row, evaluates the concurrency policy, and creates one `pipeline_runs` row (`RUNNING`, or `SKIPPED`) and all nodes in `pipeline_run_nodes` as `PENDING`. The definition actually used (node and job ids, run input, timeout) is saved in `pipeline_snapshot`.
   - Scheduler delivers at least once (duplicates are possible), so `(schedule_id, scheduled_at)` has a unique constraint and the second delivery returns the first run.
2. **Advance**: locks the `pipeline_runs` row with `SELECT ... FOR UPDATE` and does the following in one transaction. The lock prevents double-starting a downstream node when several upstream nodes finish at the same time.
   - Sync each node's state with its execution's state.
   - Resolve the `PENDING` nodes whose outcome is decided by their upstream states. For nodes to start, create an execution as `PENDING` and set the node to `RUNNING`. Nodes that can definitely not start become `UPSTREAM_FAILED` / `SKIPPED` (propagated transitively).
   - When all nodes are in a terminal state, finalize the run's status.
   - After commit, start job-runner for the created executions (execution name = the execution's id). It checks with `DescribeExecution` before starting, so the same node is not started twice. An execution that failed to start stays `PENDING` and is started by the next advance.
3. **Events**: when a node's job-runner execution ends, the orchestrator receives the Execution Status Change event, records the final status, then advances the run. If the orchestrator fails, EventBridge retries it (advance gives the same result however many times it runs).
4. **Stop / timeout**: set the run to `ABORTED` / `TIMED_OUT`, set `PENDING` nodes to `ABORTED`, then stop running nodes with `StopExecution`. Advancing a final run starts nothing.
5. **reconciler**: every 10 minutes, times out runs past `timeoutSeconds` and advances `RUNNING` runs that have not been updated for 5 minutes or more (covering missed events, nodes that failed to start, and executions of nodes the reconciler itself finalized). So a run's timeout can take effect up to about 10 minutes late.

`triggerRule` (decision based on upstream states):

| `triggerRule`           | Starts when                         | Definitely does not start when |
| ----------------------- | ----------------------------------- | ------------------------------ |
| `all_success` (default) | All upstream nodes are `SUCCEEDED`  | `UPSTREAM_FAILED` as soon as any upstream fails, without waiting for the rest. `SKIPPED` if none failed but any is `SKIPPED` |
| `all_done`              | All upstream nodes are terminal     | Never |
| `one_failed`            | Immediately when any upstream fails | `SKIPPED` if all upstream nodes are terminal and none failed |
- "Failed" means `FAILED` / `TIMED_OUT` / `ABORTED` / `UPSTREAM_FAILED`. `SKIPPED` is neither success nor failure.
- Run status: once all nodes are done, `FAILED` if any node failed (the failed nodes go in `error.cause`), otherwise `SUCCEEDED`. A run is still `FAILED` even if a `one_failed` node cleans up. A stop is `ABORTED`, a timeout is `TIMED_OUT`, and a run skipped by the concurrency policy is `SKIPPED`.
- Node input: a shallow merge of the job's `input` → the node's `input` → the run input (the schedule's `input`, or the manual run's `override.input`), in that order. The run input goes to every node. Dates and the like are derived by the job from `context.scheduledAt` (the run's scheduled time) (no template expansion).
- At apply time, cycles, references to nonexistent jobs or nodes, and unknown `triggerRule` values are validated.
- **Retry from failed nodes** (`POST /pipeline-runs/{id}/retry`): creates a new run from a failed, timed-out, or stopped run (`retry_of` points to the original run). The definition and input come from the original run's snapshot. Nodes that were `SUCCEEDED` in the original run take over that execution and become `SUCCEEDED`. All other nodes (including `SKIPPED`) are decided again. The concurrency policy applies as for a normal run. The job definitions themselves are the latest at run time, so a job can be fixed before retrying.

### 2.6 Logs

- Lambda: reads the function's log group (overridable in the definition, default `/aws/lambda/<name>`) with `FilterLogEvents`. If the RequestIds of all attempts are known (attempts that succeeded on AWS), it filters by RequestId; otherwise (failed attempts, still running, MiniStack) it filters by the time range from the execution's start to its end. In the latter case, logs from other invocations of the same function may be mixed in. The JSON log format is recommended.
- ECS: the log group and stream (`<prefix>/<container>/<taskId>`) are determined from the Task Definition's `logConfiguration` (awslogs). The task is found from the attempt records (after it ends), or while running, by `ListTasks` on the task definition family and then picking the one whose `DescribeTasks` `group` is `job-jockey:<execution id>` (`ListTasks` cannot filter by group).
- API: `GET /api/v1/executions/{id}/logs?nextToken=&since=` pages forward from the start. `nextToken` carries the conditions of the first page and is accepted only within that execution's log group, stream, and time range (so a client cannot tamper with it to read other logs).
- `?tail=true` reads the last 50 events, then `?olderToken=` reads backward 200 events at a time before that. CloudWatch Logs can only read forward, so it searches for a time range just before the cursor that fits in a few pages and has enough events (start with the last minute, widen if too few, narrow if too many). For sections too dense to find such a range, it reads through the pages and keeps only the last events. `olderToken` holds only a timestamp (and the number of events already read in the same millisecond); the server recomputes the time range, so nothing outside the execution can be read.
- The console shows the tail and loads older logs with "Load older". While running, it polls with `since` and follows. It keeps up to 5,000 events, newest first, and drops the oldest beyond that (so browser memory does not keep growing for long-running jobs).

### 2.7 Notifications

- An Incoming Webhook URL is tied to one channel. In the config files, destinations are defined as named `NotificationDestination`s, and jobs / pipelines reference them by name.
- Webhook URLs are not kept in the repository. They are stored in Secrets Manager (`job-jockey/slack/<destination>`), and the config files contain only the secret name. Values are put in manually or by a separate operational procedure.
- Notification events are `failure` (`FAILED`) / `success` (`SUCCEEDED`) / `timeout` (`TIMED_OUT`) / `skipped` (`SKIPPED`) / `long_running`. `ABORTED` (stopped by a person, or caught up in a run's stop or timeout) is not notified.
  - A job's notification settings apply to all of that job's executions (including pipeline nodes). A pipeline's settings apply to the run's result.
  - `long_running` has `longRunningAfterSeconds` per destination, and is sent once when a running execution / run passes that time since `started_at`. The check is done by the reconciler (every 10 minutes), so it is late by up to that much.
- Path: producer → SQS → notifier Lambda → Slack. Retries and the DLQ are handled by SQS (DLQ after 5 attempts; the notifier returns only the failed messages with `ReportBatchItemFailures`). The notifier runs outside a VPC.
- **Producer**: instead of reacting to individual events, it sweeps the DB (`packages/core/src/notifications`). For executions / runs that have ended (have `finished_at`) but have an empty `notified_at`, it claims them by setting `notified_at` with a conditional UPDATE, then sends the message to SQS. If sending fails, the claim is reverted.
  - The orchestrator sweeps on every event, and the reconciler every 10 minutes. This way, however it ends (job-runner, stop, reconciler, queue timeout, etc.), the same code notifies exactly once (things that end only through the API, such as a queued run skipped by a manual stop, are delayed until the next sweep).
  - `long_running` is claimed the same way by conditionally updating `long_running_notified` (an array of thresholds already sent).
  - Rows that had ended before the notification mechanism was introduced are marked as notified by a migration (so past ones are not sent right after deploy).
- Message: a first line like `:x: Job *daily-report* FAILED after 3m`, an error summary (quoted), and a link to the console (`CONSOLE_URL`).
- Local: `local-stack` receives at `/__dev/slack` in place of the Webhook and logs it. The notifier inside MiniStack reaches it via `host.docker.internal` (`extra_hosts` in compose.yaml).

```yaml
apiVersion: job-jockey/v1
kind: NotificationDestination
metadata:
  name: data-platform-alerts
spec:
  slack:
    webhookSecret: job-jockey/slack/data-platform-alerts # value lives in Secrets Manager
    channelLabel: "#data-platform-alerts" # for display
```

### 2.8 DB

- Aurora DSQL (a PostgreSQL 16 compatible serverless DB, `infra/modules/database`). It charges only for usage (DPU) and storage, with no capacity settings and no stop / resume.
- Access is via node-postgres + Drizzle ORM (`packages/core/src/db/client.ts`). Instead of a password it uses an IAM auth token (`@aws-sdk/dsql-signer`, DB role `admin`, IAM `dsql:DbConnectAdmin`) and connects to the public endpoint over TLS. Lambdas can stay outside a VPC. DSQL drops connections after 1 hour, so they are reopened every 50 minutes.
- Concurrency control is optimistic (OCC). The losing transaction fails at commit with 40001, so `createDb` retries each transaction (and each statement outside a transaction) up to 8 times. So transaction callbacks must not contain non-DB side effects (recording spans, AWS calls).
  - DSQL treats `SELECT ... FOR UPDATE` as a write. Serialization by job rows, pipeline rows, and `locks` rows (§2.4, config-apply) works because the side that commits later fails and retries. Local PostgreSQL (read committed) achieves the same by making the other side wait on the row lock. Repeatable read is not used, since after waiting for the lock it would carry on with the old snapshot.
- Nothing DSQL lacks is used. Enum types are replaced with text plus CHECK, `uuidv7()` with ids generated in the app (`db/uuid.ts`), and advisory locks with FOR UPDATE on rows in the `locks` table. `SKIP LOCKED` and sequences are not used either. One transaction can modify at most 3,000 rows, so bulk deletes are split below that.
- Migrations are generated with drizzle-kit and applied by the `migrate` Lambda, invoked from CI, using a custom migrator (`packages/core/src/db/migrate.ts`).
  - DSQL runs each DDL statement in its own transaction and cannot mix DDL and DML. So statements are applied one at a time, and progress is recorded in `job_jockey_migrations`. If it fails midway, it resumes from where it stopped.
  - For DSQL, indexes become `CREATE INDEX ASYNC IF NOT EXISTS` and it waits until they are built (`CALL sys.wait_for_job`; if one was created by an attempt that failed before recording, it checks that the index is valid and moves on), and foreign keys to existing tables are added with `NOT VALID`.
  - Syntax DSQL does not support is detected for every migration by a unit test.
- **Retention**: the `retention` Lambda does the following (`packages/core/src/retention`, `infra/modules/retention`). It runs daily at 03:00 JST as job-jockey's own job `job-jockey-retention`. The function is tagged `job-jockey:managed=true` and has no EventBridge rule. Its run history and manual runs are handled in the console like any other job.
  - Its definition lives in `config/` of the ops repository like any other job. To keep everything that runs in `config/`, it is not added implicitly. `jojo init` writes the file (`packages/core/src/config/system.ts`), and it is committed to the ops repository.
  - If it is left out, execution history keeps piling up, so config-apply / config-plan reject a config with no job that runs the retention function (passed in by Terraform as `RETENTION_FUNCTION_ARN`). The name does not matter. `jojo validate` does not touch AWS and does not know the function, so it skips this check (the PR's `jojo diff` shows it).
  - The reconciler is not started by job-jockey itself. Its role is to fix things when the scheduler or job-runner breaks, so depending on them would make it stop with them (it stays an EventBridge rule).
  - Deletes `idempotency_keys` older than 7 days (`IDEMPOTENCY_KEY_RETENTION_DAYS`). A key only matters while the same request is being resent, so they are not archived. Keys of requests that never completed (`pending`) are deleted the same way.
  - Executions and pipeline runs more than 180 days (`EXECUTION_RETENTION_DAYS`, `execution_retention_days` in the stack) past their end are written to the archive bucket, then deleted. Executions of pipeline nodes are handled together with their run.
  - A retry (`retry_of`) takes over the executions of succeeded nodes from the previous run, so the original run and the runs retried from it (recursively) form one group. A group is deleted only when all its runs and their executions ended before the cutoff.
  - The destination is `<table>/<yyyy>/<mm>/<dd>/<id of the first row>.jsonl.gz` (the date is the first row's `created_at`). It is gzipped JSON Lines with one record per line, and the column names are the Drizzle property names (camelCase). If deletion fails after writing, the next run rewrites the same rows to the same key. When reading with Athena or similar, deduplicate by `id`.
  - The bucket is private. Objects move to Glacier Instant Retrieval after 30 days. By default they are never deleted (an expiration can be set with `archive_expiration_days` in the stack).
  - For deleted executions / runs, the API returns 410 instead of 404, and the console shows "Archived". The API also receives the retention period (`EXECUTION_RETENTION_DAYS`) and treats an id that is not in the DB as archived if the creation time embedded in its UUIDv7 is older than the retention period (nothing can end before it is created, so anything created after the cutoff has not been deleted). Even an id that never existed is reported as archived if its time is old enough. `resource_id` in the audit log is left as is.
  - An execution row can be large, so they are read 10 rows at a time. To stay within DSQL's 3,000-row limit, Idempotency-Keys are deleted 1,000 at a time, and run groups as many at a time as fit in the row count (a single group that exceeds it is an error, since deleting it in parts would leave it half archived). One minute before the Lambda timeout (15 minutes), it stops without starting a new group and leaves the rest for the next run.
  - Locally it is not scheduled; `pnpm dev:retention` runs the same process (MiniStack bucket `job-jockey-local-archive`).

### 2.9 Local development environment

Development without an AWS account is a requirement. `pnpm dev` starts the following together.

| Role     | Local | AWS |
| -------- | ----- | --- |
| Console  | Vite (HMR) | S3 + CloudFront |
| API      | `packages/local-stack` (Node.js, auto-restarts with `--watch`) | Function URL → Lambda |
| Auth     | Mock OIDC. Issues claims shaped like Cognito access tokens, with switchable users and roles | Cognito + Google SAML |
| DB       | PostgreSQL 16 in Docker Compose (node-postgres) | Aurora DSQL (node-postgres + IAM) |
| AWS      | MiniStack in Docker Compose. `infra/envs/local` is applied with Terraform (below) | Each service |
| Config   | The sample config in `packages/local-stack/config` is applied with `jojo --local` | `config/` is applied by config-apply |
- The DB driver is switched by whether `DATABASE_URL` is set (`packages/core/src/db/client.ts`). App code depends only on the shared `Db` type.
- `infra/envs/local` is the same `scheduler` module (Scheduler group, roles, DLQ), `runner` module (job-runner state machine, the `runner-steps`, `orchestrator`, and `pipeline-starter` Lambdas, event rules), and `notifications` module (queue, DLQ, notifier) as production, plus Lambdas for sample jobs and secrets. `pnpm dev` builds the Lambda bundles first. config-apply and similar Lambdas are not deployed; `jojo --local` runs the same code (the config service in `packages/core`) in-process.
- The local API (local-stack) points the AWS adapters at MiniStack for manual runs, stops, and log fetching. The sample config's job `extract` runs on a schedule every 5 minutes. The pipeline `sample-etl` (two `extract`s fan in to `load`) can be run manually.
- e2e (`e2e/`) uses the same local-stack. In CI, browser e2e also runs against the development environment (`pnpm dev`) to make sure it is not broken.

#### Reproducing AWS services (milestone 2 onward): hybrid strategy

Dependencies on EventBridge Scheduler / Step Functions / CloudWatch Logs / SQS / Secrets Manager / Lambda / ECS are handled in two layers.
1. **Ports (abstraction)**: domain logic (`packages/core`) does not depend on the AWS SDK directly, only on interfaces that serve as ports.
   - `ScheduleRegistry`: create, update, delete, and list schedules (EventBridge Scheduler)
   - `WorkflowEngine`: start, stop, and get the status of executions (Step Functions)
   - `LogStore`: fetch job logs (CloudWatch Logs)
   - `EventQueue`: send notification events (SQS)
   - `SecretStore`: fetch Webhook URLs etc. (Secrets Manager)
   - `ResourceInspector`: check that ARNs in config files exist and have the tags (Lambda / ECS)
2. **Adapters**: each port has exactly one implementation, using the AWS SDK (the `aws` adapter). The same implementation is used locally, pointed at [MiniStack](https://github.com/ministackorg/ministack) with `AWS_ENDPOINT_URL`. There are no local-only implementations.

As a result:
- **Unit tests** are written against in-memory implementations of the ports (the testing exports of `packages/core`). AWS SDK mocks are not used.
- **Adapter tests** start MiniStack with testcontainers and call the real APIs (the e2e integration tests).
- **Local development** (`pnpm dev`) can be checked end to end: the Scheduler on MiniStack actually starts Step Functions, and the job (Lambda) runs. Resources on MiniStack (state machine, Scheduler group, queues, etc.) are created by applying the same Terraform modules as production to MiniStack, so the state machine definition does not drift.
- **Moving to another cloud**, if it becomes necessary, is a matter of swapping the adapters.

Things that do not use an emulator:
- Auth: keeps using mock OIDC (no emulator can reproduce Google SAML).
- DB: uses PostgreSQL 16 (the version DSQL is compatible with). There is no DSQL emulator, so the differences from DSQL (OCC, async indexes, unsupported syntax) are absorbed and detected by the migrator and unit tests (§2.8).

Emulator choice: LocalStack is not used, because since 2026.03 it requires an auth token and its free plan is limited to non-commercial use. Among the free alternatives, MiniStack is used (MIT, the most users, runs Node.js Lambdas without Docker).

Results checked with MiniStack 1.5.32 (2026-10-24):

| Item | Result |
| ---- | ------ |
| Scheduler `rate` / `at()` fires and starts Step Functions (input is passed, auto-deleted after running) | Works |
| Scheduler cron + timezone, disable, list, delete | Works |
| Step Functions → `lambda:invoke` (real Node.js 24 code) | Works |
| Stopping an execution (ABORTED), Task `TimeoutSeconds`, Catch | Works |
| Execution Status Change events arrive via an EventBridge rule | Works (RUNNING / SUCCEEDED / ABORTED) |
| Lambda logs go to CloudWatch Logs, SQS, Secrets Manager | Works |
| Apply with Terraform (AWS provider 6.x), no diff on re-plan | Works |
| Lambda on MiniStack connects to PostgreSQL in Docker Compose | Works |
| Status change event → EventBridge rule → Lambda (orchestrator) | Works (FAILED arrives too) |
| SQS → Lambda (event source mapping, notifier) | Works |
| Lambda on MiniStack reaches a server on the host (`host.docker.internal`, needs `extra_hosts`) | Works |
| Lambda on MiniStack (orchestrator) starts Step Functions (downstream pipeline nodes) | Works |
| Scheduler `rate` starts a Lambda (pipeline-starter) | Works |
| `ecs:runTask.sync` | Not verified (below) |

Differences from AWS, and how they are handled:
1. **Lambda error names**: errors thrown by a function become `Runtime.HandlerError` regardless of name (on AWS they keep the name the function gave). job-runner's Retry / Catch do not depend on error names and use only `States.ALL` / `States.Timeout` / `States.TaskFailed`.
2. **Timeouts**: the state machine's overall `TimeoutSeconds` and a Task's `TimeoutSecondsPath` (and setting it with JSONata) have no effect. Only a fixed `TimeoutSeconds` written on a Task works. Job timeouts differ per job, so they are implemented with `TimeoutSecondsPath` on the `Run` state, on the assumption that they do not work locally (recording a timeout is covered by unit tests).
3. **No `SdkResponseMetadata.RequestId` in `lambda:invoke` output**: log fetching filters by RequestId by default, and falls back to filtering by the execution's start-to-end time when there is no RequestId.
4. **Lambda log format**: logs come out as plain text even when JSON format is set. Log reading supports both formats.
5. **ECS**: MiniStack starts real containers through the Docker socket, but mounting the socket gives the emulator control over the host's Docker. So it is not mounted by default, and ECS jobs are not run locally (for steps to try only applying and displaying the config, see "Adding an ECS job" in the README). The ECS path is covered by unit tests (in-memory port implementations) and by checks in the real environment after deploy.
6. **Map state** (not verified): an external comparison article reports that parallel execution is unstable. Pipeline state is kept in the DB, so Map is not used.
7. **Scheduler context attributes**: `<aws.scheduler.scheduled-time>` in the input is not substituted. If the scheduled time cannot be parsed as a date, `Prepare` uses the workflow's start time (`$$.Execution.StartTime`). pipeline-starter uses the time it received (duplicate delivery detection does not work in this case).
8. **Stop reason**: the `cause` of `StopExecution` does not appear in `DescribeExecution` or the status change event. The API records who stopped it itself.
9. **Log filter patterns**: `?term` (contains any of) is not supported. It is used only when filtering by RequestId, and RequestIds are not available on MiniStack (3.), so it is never used locally.

The Lambdas on MiniStack (`runner-steps`, `orchestrator`, `pipeline-starter`) run inside the MiniStack container and connect to PostgreSQL (`postgres:5432`) over the Docker Compose network. e2e builds the same setup (shared network and aliases) with testcontainers.

Other differences, and Scheduler retries, `FlexibleTimeWindow`, etc., are checked in the real environment after deploy.

### 2.10 Monitoring

Job failures reach the job owners through Slack notifications. CloudWatch alarms tell operators when this system itself is unhealthy (`infra/modules/observability`; SNS topic → email to `alarm_emails`, and Slack channels `alarm_slack_channels` via Amazon Q Developer in chat applications). The topic is encrypted with a customer managed key. The key policy of the AWS managed key (`alias/aws/sns`) cannot grant CloudWatch access, so alarms could not publish. The Amazon Q Developer API is not available in every region (not in Tokyo, for one), so the channel configuration is always created in `us-west-2` (the configuration itself is global and can subscribe to topics in any region).

| Alarm                    | Condition |
| ------------------------ | --------- |
| `<role>-errors`          | 1 or more errors in 5 minutes on a system Lambda (API, config-apply, reconciler, runner-steps, orchestrator, pipeline-starter, notifier, retention) |
| `reconciler-not-running` | The reconciler has not been invoked for 3 periods (30 minutes) (missing data is also treated as a breach) |
| `<role>-dead-letters`    | There are messages in the notification or Scheduler DLQ |
| `api-5xx`                | 5 or more Function URL 5xx (`Url5xxCount`) in 5 minutes (the API returns unexpected errors as 500, so they are not Lambda errors) |

The dashboard (named after the environment) shows job execution counts (job-runner Started / Succeeded / Failed / TimedOut / Aborted), Lambda errors and p95 duration, API requests, 5xx, and p95 response time, DLQs, and DSQL DPU, transaction count, and OCC conflict count. DSQL has no capacity limit, so there are no capacity alarms. Conflicts are absorbed by retries and alarm only as Lambda errors when the retries run out.

### 2.11 Tracing (OpenTelemetry)

OpenTelemetry is used for two purposes.
1. **Observing the system itself**: show in one trace where an execution / pipeline run was slow or stuck, across schedule → `Prepare` (including queue wait) → attempts → finalization → starting downstream nodes → notification. The metrics and alarms in §2.10 stay as they are for per-component health.
2. **Connecting to jobs**: pass the parent span context to the job. If a job is instrumented with OTel, the trace connects from the job-jockey execution into the job. job-jockey does **not collect** job telemetry. Instrumenting jobs and sending their telemetry is each team's responsibility (so job-jockey does not become a cross-team observability platform).

#### Trace units and IDs

W3C Trace Context is not propagated automatically across Step Functions, EventBridge, and SQS (Step Functions only propagates the X-Ray header). Instead of relying on propagation, **the trace ID and the parent span ID are computed deterministically from ids in the DB or the message**. Any Lambda can build the same parent from the ids it has and attach spans to it.

| Target                   | trace ID                                   | span ID |
| ------------------------ | ------------------------------------------ | ------- |
| Pipeline run             | `x(pipeline_runs.id)`                      | `h("run", runId)` |
| Execution (single job)   | `x(executions.id)`                         | `h("execution", executionId)` |
| Execution (node)         | `x(run id)` (joins the run's trace)        | `h("execution", executionId)`, parent is the run span |
| Attempt                  | Same as the execution                      | `h("attempt", executionId, attempt)`, parent is the execution span |
- `h(...)` is the first 8 bytes of the SHA-256 of the arguments joined with `:`.
- ids are UUIDv7 (the first 48 bits are the creation time in milliseconds, so they sort by creation order). They are generated in the app (`packages/core/src/db/uuid.ts`) and used as each table's `id` (DSQL has no `uuidv7()`). Within the same millisecond, a counter keeps the order.
- The trace ID uses the X-Ray format (first 4 bytes are epoch seconds, the remaining 12 bytes are random), because the X-Ray OTLP endpoint (§7) accepts it. `x(id)` is the 4 bytes of the id's creation time in epoch seconds followed by the low 12 bytes of the id. The low 12 bytes keep the low 16 bits of the milliseconds, so together with the seconds the id can be recovered (trace ID and id are one-to-one). Trace IDs not computed from an id (API requests, reconciler cycles) are also built from 4 bytes of epoch seconds and 12 random bytes.
- The rightmost 7 bytes stay random, so the W3C random flag requirement is met too. Probability sampling decided by trace ID (`TraceIdRatioBased`) gives the same decision in every Lambda.
- A run created by retry from failed nodes (§2.5) gets a new trace, with a span link to the span of the `retry_of` run. The spans of the `SUCCEEDED` nodes it took over stay in the original run's trace.
- The computation lives in `packages/core/src/telemetry`. Domain logic uses only `@opentelemetry/api`. The SDK is initialized (`@job-jockey/core/telemetry/sdk`) in each Lambda's entry point (`withTelemetry`) and in local-stack. Without the SDK, it is a no-op.
- A span with a computed ID is created by handing the ID to the SDK's `IdGenerator` as the ID of the next span. Spans are recorded afterward with explicit times (using the times in the DB).

#### Spans

| span                 | Emitted by                                     | Duration                        | Main attributes (`jobjockey.*`) |
| -------------------- | ---------------------------------------------- | ------------------------------- | ------------------------------- |
| `pipeline_run`       | Sweep of ended runs (§2.7)                     | `created_at` to `finished_at`   | pipeline, trigger, status, schedule_lag_ms. For a retry, a link to `retry_of` |
| `execution`          | Sweep of ended executions (§2.7)               | `created_at` to `finished_at`   | job, trigger, status, attempts, schedule_lag_ms, queue_wait_ms |
| `prepare`            | `Prepare` (when it decides)                    | During the call                 | action (`run`/`wait`/`skip`), lock_wait_ms |
| `queue_wait`         | `Prepare` that leaves the queue                | `queued_at` to the time it left | action (`run`/`skip`) |
| `attempt`            | `FinishAttempt`                                | `attemptStartedAt` to the end   | attempt, runner, outcome, `aws.lambda.request_id` / `aws.ecs.task.arn` |
| `orchestrator.event` | Each orchestrator event                        | During processing               | workflow_status, recorded, event_delay_ms (delay from the event time), started_nodes |
| `notify`             | Each notifier message                          | During processing               | notification.event, notification.destination, notification.receive_count |
| `reconcile.fix`      | Each execution the reconciler finalized        | During the fix                  | fix (`not_started` / `missed_outcome`). A link to the reconciler span |
- The `execution` and `pipeline_run` spans are emitted by the notification producer (§2.7) when it claims an ended row, so that however it ends, the same code emits them exactly once. Until the notification sweep runs (an orchestrator event or a reconciler cycle), there is no parent span, so trace viewers show the child spans without a parent.
- Notification messages carry a `traceparent` (the span of the target execution / run), and the notifier uses it as the parent.
- API requests get their own per-request trace (`apps/api/src/telemetry.ts`; the span name is the RPC path, like `POST /jobs/{name}/runs`). Manual runs, stops, and retries add a span link to the span of the target execution / run.
- Each reconciler cycle also gets its own trace.
- Schedule lag, queue wait, and lock wait are recorded as span attributes first. If an alarm becomes necessary, they are promoted to metrics.

#### Propagation to jobs

- `Prepare` computes the `traceparent` (`00-<trace ID>-<attempt span ID>-<flags>`) for the first attempt, and `FinishAttempt` for the next attempt on retry. It goes into the Lambda's `context.traceparent` and the ECS environment variable `TRACEPARENT`. The state machine definition does not change (`Prepare` / `FinishAttempt` already build the payload and environment variables).
- Job convention (recommended): if instrumenting with OTel, use this `traceparent` as the parent. Emit `trace_id` in logs.
- If both are sent to the same backend in the same AWS account, the job-jockey spans and the job spans form one trace.

#### Destination and local

- Lambdas are outside a VPC, so the SDK sends directly over OTLP/HTTP. The Collector Lambda extension (ADOT Layer) is not used because it lengthens cold starts. `forceFlush` is called before returning.
- Sampling: execution / run traces are few, so all are kept (spans with `jobjockey.execution.id` / `jobjockey.pipeline_run.id` are always kept, and their children follow the parent). API requests are sampled by ratio (`OTEL_TRACES_SAMPLER_ARG`, default 1).
- The destination is switched by `OTEL_EXPORTER_OTLP_ENDPOINT` alone. If it is unset, the SDK is not initialized. In Terraform it is passed via `telemetry_environment` of the `runner` and `notifications` modules. The AWS-side backend is undecided (§7), so it is not yet passed in AWS environments (or to the API and reconciler).
- Local: sends to Jaeger in Docker Compose (UI at http://localhost:16686). The local-stack API sends to `localhost:43180`, and Lambdas inside MiniStack send to `jaeger:4318` over the compose network.
- Console: execution details and run details show a link to the trace. The trace ID can be computed from the id, so no DB column is added. `trace_id` is added to the API responses (`Execution` / `PipelineRun`), and the link is built from `traceUrlTemplate` in `/config.json` (`{traceId}` is replaced with the 32-digit hex, `{xrayTraceId}` with the X-Ray console notation `1-<first 8 digits>-<remaining 24 digits>`. For X-Ray, `https://<region>.console.aws.amazon.com/cloudwatch/home?region=<region>#xray:traces/{xrayTraceId}`. Terraform's `trace_url_template`; Jaeger locally). If unset, no link is shown.
- Log fetching (§2.6) stays as it is. Once job logs emit `trace_id`, logs from other invocations could be excluded when filtering by time range; this will be considered then.

## 3. Data model

| Table                       | Main columns |
| --------------------------- | ------------ |
| `jobs`                      | id, name (unique), description, runner (`lambda`/`ecs`), target jsonb, default_input jsonb, timeout_sec, retry jsonb, concurrency jsonb, notifications jsonb, log_config jsonb, owner_team, config_revision, deleted_at |
| `pipelines`                 | id, name (unique), description, nodes jsonb, concurrency jsonb, timeout_sec, notifications jsonb, owner_team, config_revision, deleted_at |
| `schedules`                 | id, target_type (`job`/`pipeline`), target_id, name, description, expression, timezone, enabled, input jsonb, start_at, end_at, activation jsonb (`{ maxMinutes }`), active_until, activated_by, scheduler_name. active_until and activated_by are the state of an operator's activation (§4): the only columns config apply does not write from config/ |
| `notification_destinations` | id, name (unique), type (`slack_webhook`), secret_name, channel_label |
| `executions`                | id, job_id, schedule_id, trigger (`scheduled`/`manual`/`pipeline`), triggered_by, pipeline_run_id, node_id, override jsonb, sfn_execution_arn, status (`PENDING`/`RUNNING`/`SUCCEEDED`/`FAILED`/`TIMED_OUT`/`ABORTED`/`SKIPPED`), scheduled_at, started_at, finished_at, error jsonb, output jsonb, attempts jsonb (per-attempt results and RequestId / task ARN), job_snapshot jsonb, queued_at, notified_at, long_running_notified jsonb |
| `pipeline_runs`             | id, pipeline_id, schedule_id, trigger, triggered_by, override jsonb, status (`PENDING` means waiting in the queue), pipeline_snapshot jsonb, retry_of, error jsonb (nodes that were skipped, stopped, timed out, or failed), scheduled_at, started_at, finished_at, notified_at, long_running_notified jsonb. `(schedule_id, scheduled_at)` is unique |
| `pipeline_run_nodes`        | pipeline_run_id, node_id, status (+ `UPSTREAM_FAILED`), execution_id |
| `config_revisions`          | id, git_sha, applied_by, applied_at, diff jsonb |
| `audit_logs`                | id, actor, actor_type (`user`/`client`/`ci`), action, resource_type, resource_id, detail jsonb, at |

Deleted jobs / pipelines are soft-deleted by setting `deleted_at`, because execution history keeps referencing them.

## 4. Config files

Config is collected in `config/` of the deploying organization's ops repository. This repository holds no organization-specific values ([deployment.md](deployment.md)).

```
config/
  jobs/<name>.yaml
  pipelines/<name>.yaml
  notifications/<name>.yaml
  envs/{dev,stg,prd}.yaml     # per-environment differences (variables, per-job overrides, enabled, etc.)
```

```yaml
# config/jobs/daily-report.yaml
apiVersion: job-jockey/v1
kind: Job
metadata:
  name: daily-report
  ownerTeam: data-platform
spec:
  runner: lambda
  target:
    functionArn: arn:aws:lambda:${AWS_REGION}:${AWS_ACCOUNT_ID}:function:jobs-daily-report
  input: { reportType: daily }
  timeoutSeconds: 600
  retry: { maxAttempts: 2, intervalSeconds: 30, backoffRate: 2 }
  concurrency: { policy: skip, max: 1 }
  schedules:
    - name: weekday-morning
      cron: "0 9 ? * MON-FRI *"
      timezone: Asia/Tokyo
  notifications:
    - on: [failure, timeout]
      destination: data-platform-alerts
  manualRun:
    overridable: [input, timeoutSeconds] # fields that may be overridden on a manual run
```

### Apply flow

- PR: CI runs `jojo validate` (static validation for all environments). For PRs that change `config/`, the result of `jojo diff --env dev|stg|prd` is commented on the PR for each environment (the `config.yml` workflow in the ops repository).
- Merge to main: applied to dev automatically. stg / prd are applied after approval through GitHub Environments (the `deploy` workflow).
  - If only `config/` changed since that environment's last successful deploy, Terraform, migrations, and the console are skipped and only `jojo apply` runs. If anything else changed, the whole thing is deployed as before and the config is applied last (so it is applied after migrations). The input `full` forces a full deploy.
- `jojo` only reads the YAML in `config/` and sends it to the Lambda; validation and apply happen on the server side, because the client is not trusted.
- **Validation**: static validation (schema, name matching the file name, variable substitution, references, DAG cycles) and checks on the AWS side (the job's Lambda / Task Definition is in the same account and region and has the `job-jockey:managed=true` tag, the Task Definition's task role and execution role are under `/job-jockey/` in the same account (excluding `/job-jockey/system/`), and the ECS cluster and destination secrets exist). Both run at plan time, so problems show up on the PR.
- **apply**: the `config-apply` Lambda reads the current state → computes the diff → updates the DB, all in one transaction holding the `config-apply` row of the `locks` table with FOR UPDATE. If anything changed, the git SHA and diff are recorded in `config_revisions` and the actor in `audit_logs`.
- **Syncing to Scheduler**: after the DB commit, Scheduler is brought in line with the DB state (create, update, delete). The DB is the source of truth; if updating Scheduler fails, the DB is not rolled back. The failure is returned as the apply result, and the next apply or the reconciler (every 10 minutes) fixes it. The sync runs even on an apply with no changes.
- **The Scheduler group is dedicated to this system**: Terraform creates only the group (`infra/modules/scheduler`); the schedules in it are managed only by config-apply and the reconciler. The sync deletes schedules in the group that are not in the DB, so schedules added to this group by Terraform (`aws_scheduler_schedule`) or by hand disappear within 10 minutes. Put non-job schedules in a different group. Schedules themselves cannot be tagged, so job-jockey ownership is indicated by the group tag `job-jockey:managed=true`.
- Resources removed from the config files are treated as deleted (deleted in Scheduler too; soft-deleted in the DB; destinations are hard-deleted since nothing references them).
- Scheduler schedule names are `<job|pipeline>.<name>.<schedule name>`. If longer than 64 characters, they are truncated and a hash is appended. A schedule's input is only ids; the definition and the schedule's `input` are read from the DB at run time.
- **Separation of permissions**: the same code is deployed as two Lambdas: `config-apply` (only the deploy workflow can call it) and `config-plan` (`CONFIG_APPLY_MODE=plan` rejects apply, and it has no write permission on Scheduler). The role the PR workflow can assume can only call `config-plan`, so config cannot be applied from a PR.
- Schedule targets are ARNs with fixed names (`<name>-job-runner`, `<name>-pipeline-starter`), and the `runner` module creates job-runner and pipeline-starter with those names.

### Operations from the console / API

- No persistent changes (definitions, schedules, enabled/disabled) can be made at all. Changes go through PRs.
- Allowed operations:
  - Manual runs of jobs / pipelines. Only the fields listed in `manualRun.overridable` can be overridden, for that run only. The override is recorded in `executions.override` but not saved to the definition.
  - Stopping a running execution / pipeline run. A stop is an operation on a run, not a change to a definition, so it is allowed (`operator` role / `execute` scope).
  - Activating a schedule: a disabled schedule whose config declares `activation: { maxMinutes }` can be turned on for 1 to `maxMinutes` minutes ([config.md](config.md)), for example to run a demo job every minute for 30 minutes, and stopped early. It is a temporary, time-bounded operation, not a change to the definition: `enabled` stays `false`, and the activation is kept next to the definition (`schedules.active_until`, `activated_by`). It needs the `operator` role / `execute` scope and is audited (`schedule.activate`, `schedule.deactivate`).
- Pausing a schedule, even in an emergency, is done by setting `enabled: false` in a PR.

How an activation runs the schedule:

- The sync to Scheduler (config apply, the reconciler) makes a schedule `ENABLED` when it is enabled, or while `active_until` is in the future. When only the activation enables it, the Scheduler end date is `active_until` (or the schedule's `endAt`, if earlier), so Scheduler stops it on time without a sync. The next sync after that, at the latest the reconciler's within 10 minutes, disables it again and drops that end date, and the schedule stays as it is from then on.
- The API updates the one schedule in Scheduler right away when it is activated or stopped, instead of waiting for the reconciler. It may only update the schedules of the group (`UpdateSchedule`, and passing the scheduler role), not create or delete them. If that update fails, the activation stays recorded, the failure is logged, and the reconciler applies it within 10 minutes.
- Activating an active schedule again starts over from now (to extend or shorten it). Activating an enabled schedule is a 400, since it runs anyway.
- Runs are ordinary scheduled runs (`trigger: scheduled`): concurrency, notifications and history are unchanged.
- Config apply keeps an activation while the schedule keeps `activation` and stays disabled, also when other fields of the schedule change. An update that removes `activation` or enables the schedule ends it, and so does deleting the schedule (or its job or pipeline). Lowering `maxMinutes` does not shorten an activation that is already running.

Console screens (`apps/web`):

| Path                                       | Contents |
| ------------------------------------------ | -------- |
| `/jobs`, `/jobs/{name}`                    | List. Details show the definition, schedules (with activation), manual run form, and recent executions |
| `/pipelines`, `/pipelines/{name}`          | List. Details show the node graph and table, definition, schedules (with activation), manual run form, and recent runs |
| `/executions?job=&status=&cursor=`         | Execution history (filters and page are kept in the URL) |
| `/executions/{id}`                         | Summary, attempts, input (override) and output, error, logs (followed while running), stop |
| `/pipeline-runs?pipeline=&status=&cursor=` | Run history |
| `/pipeline-runs/{id}`                      | Graph with nodes colored by state (nodes link to their executions), node table, summary, stop, retry from failed nodes |
| `/audit?action=&cursor=`                   | Audit log (manual runs, stops, retries, schedule activations, config applies). Links to the target execution / run / job or pipeline / config change |
| `/config-revisions/{id}`                   | Changes from one config apply (git SHA, changed resources and fields) |
- Running executions / runs are reloaded every 3 seconds, lists every 10 seconds.
- Manual run, stop and activation buttons are shown only when the permissions from `/me` include `execute` (the API rejects them too). A stop, and stopping an activation, ask for confirmation in a dialog.
- The manual run form creates one Idempotency-Key each time it opens. A double submit, or a resend when the response did not arrive, does not create two runs.
- The graph places columns by upstream depth (left to right). It is drawn in SVG without a library.
- No UI library is used; styles live in `src/styles.css` (light / dark follows the system setting).

## 5. API (v1)

```
GET    /api/v1/me
GET    /api/v1/jobs                          GET /api/v1/jobs/{name}
GET    /api/v1/pipelines                     GET /api/v1/pipelines/{name}
GET    /api/v1/schedules?targetType=&target=
POST   /api/v1/jobs/{name}/runs              (manual run, with override, supports Idempotency-Key header)
POST   /api/v1/pipelines/{name}/runs         (manual run, with override, supports Idempotency-Key header)
POST   /api/v1/jobs/{name}/schedules/{schedule}/activations             (activate a schedule, body { minutes })
POST   /api/v1/jobs/{name}/schedules/{schedule}/activations/stop        (end the activation early)
POST   /api/v1/pipelines/{name}/schedules/{schedule}/activations        (as for jobs)
POST   /api/v1/pipelines/{name}/schedules/{schedule}/activations/stop
GET    /api/v1/executions?job=&status=&from=&to=&cursor=
GET    /api/v1/executions/{id}
POST   /api/v1/executions/{id}/stop
GET    /api/v1/executions/{id}/logs?nextToken=&since=&tail=&olderToken=
GET    /api/v1/pipeline-runs?pipeline=&status=&cursor=
GET    /api/v1/pipeline-runs/{id}            (includes per-node state)
POST   /api/v1/pipeline-runs/{id}/stop
POST   /api/v1/pipeline-runs/{id}/retry      (retry from failed nodes, supports Idempotency-Key header)
GET    /api/v1/audit-logs?action=&actor=&resourceId=&cursor=
GET    /api/v1/config/revisions?cursor=      GET /api/v1/config/revisions/{id}
```

- Definitions are in `packages/proto/proto/jobjockey/v1/*.proto` (protobuf; lint, compatibility checks, and code generation with buf). gRPC is not used; routes, authorization, and the client are derived from the `(http)` (method and path) and `(permission)` options on each RPC. Only `/health` (liveness check) is JSON outside the proto.
- Bodies are `application/x-protobuf`, or `application/json` in protobuf's JSON format. Responses are binary if `Accept` includes protobuf, otherwise JSON (for curl). GET builds the request from the path and query (keys are JSON field names), POST from the body (path values take precedence over the body). Unknown query parameters are 400.
- The shape of the input (UUIDs, names, ranges, enums) is validated with protovalidate. Rules that depend on the DB or state (overridable, existence, 409) are checked in the core services. Validation of the YAML in `config/` is separate from the API and stays on zod.
- The SPA and e2e call the API type-safely with `createClient` from `@job-jockey/proto` (binary).
- The reference is `packages/proto/doc/api.md`. During `buf generate`, a custom plugin (`packages/proto/src/doc.ts`) generates it from the `.proto` comments, `(http)`, `(permission)`, and the protovalidate rules, and CI checks that it is up to date.
- Errors are returned as `jobjockey.v1.Error { message }` (input validation errors have the same shape). A manual run whose `override` contains a field not in `manualRun.overridable` is 400. So is activating a schedule whose config has no `activation`, an enabled one, or for more than its `maxMinutes`; stopping an activation that is not running is 409.
- A manual pipeline run returns 202 even if starting nodes fails after the run is recorded (the reconciler starts the nodes that could not be started). A run skipped by the concurrency policy also returns 202, and the run is `SKIPPED`.
- `Idempotency-Key` is scoped to the caller (user / M2M client). The same key with the same request returns the first execution; with a different request it is 400; if the first request is still in progress it is 409. If starting fails, the key is released.
- Hono's `hono/aws-lambda` adapter handles Function URL events (payload format 2.0).

## 6. Repository layout

```
apps/
  web/              React + Vite + TanStack Query/Router
  api/              Hono (Function URL → Lambda). Serves the RPCs from packages/proto over HTTP
  workers/          config-apply, migrate, reconciler, runner-steps (job-runner's Prepare / FinishAttempt), orchestrator, pipeline-starter, notifier, retention
  jojo/             CLI to validate / diff / apply config files
packages/
  proto/            API .proto and generated code, HTTP encoding/decoding, typed client
  core/             domain logic, Drizzle schema, config (schema, validation, plan, apply, Scheduler sync), executions (prepare, attempt, finalize, manual run, stop, logs), pipelines (run start, advance, stop, retry, triggerRule, queue), schedule activation, notifications, audit log, retention (archiving old executions), ports and AWS adapters
  local-stack/      local development: mock IdP, API server, sample config
infra/
  modules/          auth, database, api, frontend, scheduler, config_sync, runner, notifications, retention, observability
  envs/example/     template root module for deployed environments (S3 backend + use_lockfile). Copy to infra/envs/<env> in the ops repository
  envs/local/       root module for MiniStack (local development, e2e)
  bootstrap/        tfstate bucket, OIDC roles for GitHub Actions (for deploy and for config-plan)
docs/
```

- pnpm workspaces. Lambdas are bundled with esbuild.
- Terraform references the Lambda zips. CI builds them before `terraform apply`.
- CI assumes a role in each account via OIDC.

## 7. Open issues

1. AWS account IDs per environment, the CloudFront custom domain and its ACM certificate, and the allowed egress IPs (office, VPN, etc.)
2. Creating the Google Workspace SAML app (a task for the Workspace admin), and the Google group names to map to roles
3. The trace backend (§2.11). The first candidate is the X-Ray OTLP endpoint (CloudWatch Transaction Search), because it stays within the same account as the jobs and teams can send to the same backend without an extra contract. Confirm that SigV4 signing is required and that trace IDs in the X-Ray format (§2.11) are actually accepted

## 8. Milestones

1. **Foundation**: bootstrap, DB, Cognito (SAML + M2M), API skeleton (Hono + JWT auth), frontend delivery (S3 + CloudFront + WAF + Function URL), CI, migrations
2. **Config and sync**: config schema, `jojo` (validate / diff), `config-apply`, Scheduler sync, reconciler
3. **Running jobs**: job-runner state machine, manual runs (override) and stops, execution records, concurrency control (allow / skip), log fetching
4. **Pipelines**: DAG validation, orchestrator, fan-out / fan-in, `triggerRule`
5. **Console**: job / pipeline lists and details, manual runs, execution history, pipeline run visualization, log viewer
6. **Notifications and operations**: Slack notifications, audit log, queue policy, dashboard and alarms, long_running notifications, retry from failed nodes
7. **Tracing**: trace ID / span ID computation, spans for system Lambdas and the API, `traceparent` propagation to jobs, local Jaeger, links to traces in the console
