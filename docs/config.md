# Configuration files

English | [日本語](config.ja.md)

Definitions of jobs, pipelines, and notification destinations. They live in `config/` of the ops repository (see [deployment.md](deployment.md)). A sample for local development is in `packages/local-stack/config`. For the steps to add your first job, see [adding-a-job.md](adding-a-job.md). Changes are reviewed in a PR, and merging to main applies them to dev. stg and prd are updated with the `deploy` workflow. Definitions cannot be changed from the console or the API ([design.md](design.md) §4). A schedule that allows it can be turned on for a while from them, which does not change the definition either ([Activating a schedule for a while](#activating-a-schedule-for-a-while)).

```
config/
  jobs/<name>.yaml            Job
  pipelines/<name>.yaml       Pipeline
  notifications/<name>.yaml   NotificationDestination
  envs/<env>.yaml             Environment (dev / stg / prd)
```

- The file name must match `metadata.name`. Names use only lowercase letters, digits, and hyphens.
- `${NAME}` in a string is replaced with the value from `variables` in the environment file. `${ENV}` becomes the environment name. `$${NAME}` becomes a literal `${NAME}`.
- Unknown keys are errors (to catch typos).

## Validating and applying

```sh
pnpm jojo validate                    # Checks syntax and references (does not touch AWS). CI runs it for every environment
```

On a PR, CI runs `jojo diff` for each environment and posts the diff as a PR comment. `diff` also checks the AWS side:
- The job's Lambda / Task Definition is in the same account and region, and has the tag `job-jockey:managed=true`
- The ECS task role and execution role are under the IAM path `/job-jockey/` in the same account (`/job-jockey/system/` is not allowed)
- The ECS cluster exists
- The notification destination's secret exists

If only `config/` changed, the `deploy` workflow after the merge only applies the configuration (Terraform does not run).

Schedules go into the EventBridge Scheduler group created by Terraform (dedicated to this system). Schedules added to this group by Terraform or by hand are deleted as not being in the DB.

Locally, you can try it against MiniStack, e.g. `pnpm dev:jojo diff --config-dir config` (see "Local development environment" in the README).

## Job

```yaml
apiVersion: job-jockey/v1
kind: Job
metadata:
  name: daily-report
  ownerTeam: data-platform
  description: Builds the daily report # Optional
spec:
  runner: lambda
  target:
    functionArn: arn:aws:lambda:${AWS_REGION}:${AWS_ACCOUNT_ID}:function:jobs-daily-report
  input: { reportType: daily } # Input passed to the job (default: {})
  timeoutSeconds: 600 # Default: 3600
  retry: { maxAttempts: 2, intervalSeconds: 30, backoffRate: 2 } # Default: no retry
  concurrency: { policy: skip, max: 1 } # allow (default) / skip / queue
  schedules:
    - name: weekday-morning
      cron: "0 9 ? * MON-FRI *" # EventBridge Scheduler cron (6 fields)
      timezone: Asia/Tokyo # Default: UTC
    - name: every-15-minutes
      rate: 15 minutes
      enabled: false # Paused
    - name: every-minute
      rate: 1 minute
      enabled: false
      activation: { maxMinutes: 30 } # Operators may turn it on for up to 30 minutes
  notifications:
    - on: [failure, timeout] # failure / success / timeout / skipped / long_running
      destination: data-platform-alerts
    - on: [long_running]
      destination: data-platform-oncall
      longRunningAfterSeconds: 1800 # Required for long_running
  logs: { logGroup: /custom/log-group } # Optional. Default: /aws/lambda/<function name>
  manualRun:
    overridable: [input, timeoutSeconds] # Fields a manual run may override for that run only
```

An ECS Fargate job:

```yaml
spec:
  runner: ecs
  target:
    clusterArn: arn:aws:ecs:${AWS_REGION}:${AWS_ACCOUNT_ID}:cluster/jobs
    taskDefinitionArn: arn:aws:ecs:${AWS_REGION}:${AWS_ACCOUNT_ID}:task-definition/etl:3
    containerName: main
    subnets: [subnet-0123456789abcdef0]
    securityGroups: [sg-0123456789abcdef0]
    assignPublicIp: false # Default
```

A schedule can also have `description`, `input`, `startAt`, and `endAt` (ISO 8601).

### Activating a schedule for a while

A schedule with `activation: { maxMinutes: <1 to 1440> }` can be turned on from the console or the API (`POST /api/v1/jobs/{name}/schedules/{schedule}/activations` with `{"minutes": 30}`) for 1 to `maxMinutes` minutes, after which it stops by itself. For example, a demo job whose every-minute schedule is normally disabled can run every minute for 30 minutes of QA with one click. Pipeline schedules can have it too ([design.md](design.md) §4).

- Only a disabled schedule (`enabled: false` here, or in the environment file) can be activated. An enabled one runs anyway, so activating it is refused. `activation` may still be written on an enabled schedule that some environment disables.
- Activating does not change the definition: `enabled` stays `false`, and `jojo diff` shows nothing. Until when it runs, and who activated it, are kept next to the definition.
- While it lasts, the schedule runs as if it were enabled, and stops at the end of the activation (or at `endAt`, if that comes first). Its runs are ordinary scheduled runs: `concurrency`, notifications, and history work as usual.
- Activating it again while it runs starts over from then, to extend or shorten it. It can also be stopped early (`POST .../activations/stop`). Both need the `operator` role (or the `execute` scope) and are recorded in the audit log.
- Applying the config keeps a running activation as long as the schedule keeps `activation` and stays disabled, even when other fields of the schedule change. Removing `activation`, enabling the schedule, or removing the schedule (or its job or pipeline) ends it. Lowering `maxMinutes` does not shorten an activation that is already running.

### Running a job

What the job receives:
- **Lambda**: Invoked synchronously with the following event. The returned value (JSON, up to 64 KiB) is recorded as the execution result. Throwing an exception means failure.

  ```json
  {
    "input": { "reportType": "daily" },
    "context": {
      "executionId": "8d6e…",
      "jobName": "daily-report",
      "trigger": "scheduled",
      "scheduledAt": "2026-10-24T00:00:00.000Z",
      "attempt": 1,
      "pipelineRunId": null,
      "nodeId": null
    }
  }
  ```

  `pipelineRunId` / `nodeId` are set when the job runs as a pipeline node.

- **ECS**: Passed to the container `containerName` as environment variables: `JOB_INPUT` (JSON), `JOB_EXECUTION_ID`, `JOB_NAME`, `JOB_TRIGGER`, `JOB_SCHEDULED_AT` (empty for manual runs), `JOB_ATTEMPT`, `JOB_PIPELINE_RUN_ID` / `JOB_PIPELINE_NODE_ID` (only for pipeline nodes). Exit code 0 means success. To see logs in the console, configure the `awslogs` log driver (with `awslogs-stream-prefix`) on the container.

How it runs:
- `input` is the job's `input` with the schedule's `input` layered on top (per top-level key). If a manual run overrides `input`, the job's `input` is not used, and the override becomes the input as is.
- `timeoutSeconds` is the limit per attempt. Exceeding it means `TIMED_OUT`.
- `retry`: On failure (including timeout), it retries up to `maxAttempts` times. After the n-th failure, it waits `intervalSeconds × backoffRate^(n-1)` seconds.
- `concurrency`: With `skip`, if `max` or more executions are running, it does not run and is recorded as `SKIPPED`. `allow` always runs. With `queue`, it waits until a slot frees up (`PENDING`, checked every 20 seconds), and waiting executions run oldest first. If no slot frees up within `maxWaitSeconds` (default 3600, at least 60), it becomes `SKIPPED`. Waiting time does not count toward `timeoutSeconds`.

  ```yaml
  concurrency: { policy: queue, max: 1, maxWaitSeconds: 7200 }
  ```

### Notifications

- Each entry in `notifications` sends to the Slack channel of `destination` (a NotificationDestination) when an event in `on` occurs.
  - `failure`: `FAILED`, `timeout`: `TIMED_OUT`, `success`: `SUCCEEDED`, `skipped`: `SKIPPED` (concurrency limit or queue wait timeout). Stopped executions (`ABORTED`) are not sent.
  - `long_running`: Sent once if the execution is still running after `longRunningAfterSeconds`. The check runs every 10 minutes, so it can be late by that much.
- A job's notifications apply to all of its executions (including those run as pipeline nodes). A pipeline's notifications apply to the run's result.
- The message includes the result, an error summary, and a link to the console.
- Only Lambdas / Task Definitions with the tag `job-jockey:managed=true` can be started. ECS task roles and execution roles go under the IAM path `/job-jockey/` (`/job-jockey/system/` is for this system's own roles and cannot be passed).

### job-jockey's own jobs

`job-jockey-retention` (archives and deletes old execution history, [design.md](design.md) §2.8) goes in `config/jobs/` like any other job. `jojo init` writes it with the following content; commit it (does nothing if it already exists).

```yaml
apiVersion: job-jockey/v1
kind: Job
metadata:
  name: job-jockey-retention
  ownerTeam: job-jockey
spec:
  runner: lambda
  target:
    functionArn: arn:aws:lambda:${AWS_REGION}:${AWS_ACCOUNT_ID}:function:job-jockey-${ENV}-retention
  timeoutSeconds: 900 # The function's timeout. The rest carries over to the next run
  concurrency: { policy: skip, max: 1 }
  schedules:
    - name: daily
      cron: "0 3 * * ? *"
      timezone: Asia/Tokyo
```

- You may change the time, notifications, and so on, as with any other job. You may also rename it.
- `jojo diff` / `jojo apply` (config-plan / config-apply) fail if no job runs that environment's retention function. Stopping it would let execution history pile up in the DB, so you can neither delete the file nor set `enabled: false` in the environment file. To pause it temporarily, set `enabled: false` on the schedule.

## Pipeline

```yaml
apiVersion: job-jockey/v1
kind: Pipeline
metadata:
  name: nightly-sales
  ownerTeam: data-platform
spec:
  nodes:
    - id: ingest-pos
      job: ingest-pos
    - id: ingest-ec
      job: ingest-ec
    - id: aggregate
      job: aggregate-sales
      dependsOn: [ingest-pos, ingest-ec] # fan-in
      triggerRule: all_success # all_success (default) / all_done / one_failed
      input: { mode: full } # Passed to this node only
    - id: alert
      job: notify-oncall
      dependsOn: [aggregate]
      triggerRule: one_failed # Runs only when aggregate fails
  timeoutSeconds: 7200 # Limit for the whole run. Default: 86400
  concurrency: { policy: skip, max: 1 } # Per run. allow (default) / skip / queue
  manualRun:
    overridable: [input, timeoutSeconds]
  schedules:
    - name: nightly
      cron: "0 2 * * ? *"
      timezone: Asia/Tokyo
  notifications:
    - on: [failure]
      destination: data-platform-alerts
```

Cycles and references to nonexistent jobs or nodes are errors. The same job may be used by multiple nodes.

### Running a pipeline

- It starts from nodes without `dependsOn`. Each time an upstream node finishes, downstream nodes whose `triggerRule` is satisfied run. Each node runs the same way as a standalone job (the job's `timeoutSeconds`, `retry`, and `concurrency` apply).
- `triggerRule`:
  - `all_success` (default): Runs when all upstream nodes succeed. If any upstream node fails, it becomes `UPSTREAM_FAILED`, which propagates further downstream.
  - `all_done`: Runs when all upstream nodes finish, regardless of result. Use it for cleanup.
  - `one_failed`: Runs as soon as any upstream node fails. If the upstream nodes finish without a failure, it becomes `SKIPPED`.
  - `FAILED` / `TIMED_OUT` / `ABORTED` / `UPSTREAM_FAILED` count as failure. A node skipped by the job's `concurrency` (`SKIPPED`) is neither success nor failure, and its `all_success` downstream nodes also become `SKIPPED`.
- Run result: `FAILED` if any node failed, otherwise `SUCCEEDED`. It stays `FAILED` even if a `one_failed` node does the cleanup.
- A node's `input` is layered in this order: the job's `input` → the node's `input` → the run's input (the schedule's `input`, manual run overrides). The run's input is passed to all nodes. If you need a date, derive it in the job from `context.scheduledAt` (the run's scheduled time).
- A run past `timeoutSeconds` becomes `TIMED_OUT`, and its running nodes are stopped. The reconciler checks every 10 minutes, so it can be up to about 10 minutes late.
- On stop, running nodes are stopped (`ABORTED`), and nodes that have not started do not run.
- With `queue`, if there is no free slot, the run waits as `PENDING`, and starts oldest first when earlier runs finish.
- A failed, timed-out, or stopped run can be "retried from failed nodes" from the console or with `POST /api/v1/pipeline-runs/{id}/retry`. This creates a new run that carries over the succeeded nodes as is and runs only the rest. It uses the original run's definition and input, but the job definitions are the latest, so you can fix a job and then retry.

## NotificationDestination

```yaml
apiVersion: job-jockey/v1
kind: NotificationDestination
metadata:
  name: data-platform-alerts
spec:
  slack:
    webhookSecret: job-jockey/slack/data-platform-alerts # Secrets Manager secret name
    channelLabel: "#data-platform-alerts" # For display
```

Do not put webhook URLs in the repository. Create the secret by hand in each environment, with a name starting with `job-jockey/`.

## Environment

```yaml
apiVersion: job-jockey/v1
kind: Environment
metadata:
  name: dev
spec:
  variables:
    AWS_REGION: ap-northeast-1 # jojo init's retention job uses AWS_REGION and AWS_ACCOUNT_ID
    AWS_ACCOUNT_ID: "123456789012"
  jobs:
    daily-report:
      enabled: false # Not created in this environment
    ingest-pos:
      schedules:
        hourly: { enabled: false } # Only the schedule is paused in this environment
  pipelines:
    nightly-sales: { enabled: false }
```
