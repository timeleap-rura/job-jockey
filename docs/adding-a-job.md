# Adding a job

English | [日本語](adding-a-job.ja.md)

The steps to run your team's Lambda / ECS Fargate task with job-jockey. For the details of each field, see [config.md](config.md).

```
1. Prepare the job (your team deploys it)
2. Prepare a notification destination (only if you need notifications)
3. Write YAML in config/
4. Validate locally
5. Open a PR (CI comments the diff for each environment)
6. Merge (applied to dev. stg / prd are applied with the deploy workflow)
7. Check that it works in the console
```

job-jockey does not create the job itself. Each team deploys its Lambda / Task Definition the usual way and registers its ARN in `config/`.

## 1. Prepare the job

Common requirements:
- Put it in the same AWS account and region as job-jockey (`region` in its `terraform.tfvars`). Each environment has its own account, so deploy it to each of dev / stg / prd.
- Add the tag `job-jockey:managed=true`. Without it, the job can be neither registered nor started.
- If you use `retry`, make the job safe to rerun (after a failure or timeout, it is called again with the same input).

### Lambda

- Invoked synchronously with the following event. `input` is the `input` from the configuration file (plus schedule and manual run overrides).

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
      "nodeId": null,
      "traceparent": "00-8d6e…-3f2a…-01"
    }
  }
  ```

- `context.traceparent` is the W3C traceparent of this attempt's span. If you instrument with OpenTelemetry, use it as the parent, and the job-jockey execution and the job's internals form a single trace (optional. See design.md §2.11 for details).

- The returned value (JSON, up to 64 KiB) is recorded as the execution result. Throwing an exception means failure.
- Set the function timeout to at least `timeoutSeconds` in the configuration file. If the function's is shorter, the function times out before job-jockey's timeout (`TIMED_OUT`), and it is recorded as a failure (`FAILED`). The Lambda limit is 15 minutes, so use ECS for longer jobs.
- Logs are read from `/aws/lambda/<function name>`. If the function writes to a different log group, set `logs.logGroup` in the configuration file.

### ECS Fargate

- Add the tag `job-jockey:managed=true` to the Task Definition. The cluster needs no tag, but it must exist.
- Create the task role and execution role under the IAM path `/job-jockey/` (e.g. `arn:aws:iam::<account>:role/job-jockey/etl-task`). Roles on other paths cannot be passed. `/job-jockey/system/` is for this system's own roles and cannot be used.
  - If the Task Definition has only the role name instead of its ARN, it resolves to a role on path `/` and does not meet the requirement.
  - `jojo diff` checks this, so it shows up in the PR.
- Input is passed to the container `containerName` as environment variables: `JOB_INPUT` (JSON), `JOB_EXECUTION_ID`, `JOB_NAME`, `JOB_TRIGGER`, `JOB_SCHEDULED_AT` (empty for manual runs), `JOB_ATTEMPT`, `JOB_PIPELINE_RUN_ID` / `JOB_PIPELINE_NODE_ID` (only for pipeline nodes), `TRACEPARENT` (this attempt's span. Same as Lambda's `context.traceparent`).
- Exit code 0 means success; anything else means failure.
- To see logs in the console, configure the `awslogs` log driver on the container with `awslogs-group` and `awslogs-stream-prefix`.
- Set the subnets and security groups for the task in `target` in the configuration file. Each team provides the network paths needed for pulling images and so on.
- A revision in the Task Definition ARN (`:3`) pins that revision. To use a new revision, change the ARN in the configuration file too.

## 2. Prepare a notification destination (optional)

Only if you send failures and similar events to Slack. If you use an existing destination (`config/notifications/`), skip this.
1. Create an Incoming Webhook in Slack.
2. In Secrets Manager in each environment's account, create a secret whose value is the webhook URL as is. Name it `job-jockey/slack/<destination name>`.
3. Write `config/notifications/<destination name>.yaml`.

   ```yaml
   apiVersion: job-jockey/v1
   kind: NotificationDestination
   metadata:
     name: data-platform-alerts
   spec:
     slack:
       webhookSecret: job-jockey/slack/data-platform-alerts
       channelLabel: "#data-platform-alerts"
   ```

Do not write the URL in the repository.

## 3. Write the configuration

Create `config/jobs/<job name>.yaml`. The file name must match `metadata.name` (lowercase letters, digits, and hyphens). A minimal example:

```yaml
apiVersion: job-jockey/v1
kind: Job
metadata:
  name: daily-report
  ownerTeam: data-platform
  description: Builds the daily report
spec:
  runner: lambda
  target:
    functionArn: arn:aws:lambda:${AWS_REGION}:${AWS_ACCOUNT_ID}:function:jobs-daily-report
  timeoutSeconds: 600
  schedules:
    - name: weekday-morning
      cron: "0 9 ? * MON-FRI *"
      timezone: Asia/Tokyo
  notifications:
    - on: [failure, timeout]
      destination: data-platform-alerts
  manualRun:
    overridable: [input]
```

- Write the account ID as `${AWS_ACCOUNT_ID}`. It is replaced with each environment's value from `variables` in the environment file (`config/envs/<env>.yaml`).
- `cron` uses the EventBridge Scheduler format (6 fields; set either day-of-month or day-of-week to `?`). Without a timezone, it is UTC.
- Only the fields listed in `manualRun.overridable` can be overridden in a manual run from the console or the API. Without it, a manual run can only use the definition as is.
- For retries, concurrency control, ECS configuration, and so on, see the "Job" section of [config.md](config.md).

If you do not want the job in a particular environment yet, disable it in that environment's file:

```yaml
# config/envs/prd.yaml
spec:
  jobs:
    daily-report:
      enabled: false # Not created in prd yet
```

You can also pause only a schedule (`jobs.<name>.schedules.<schedule name>.enabled: false`).

## 4. Validate locally

```sh
pnpm jojo validate
```

Checks syntax, that names match file names, variable substitution, and references (destination and job names), for every environment. It does not touch AWS, so no credentials are needed. CI runs the same check.

## 5. Open a PR

On a PR that changes `config/`, CI runs `jojo diff` for each environment and comments what will change on the PR. `diff` also checks each environment's account, so it fails here if the job is not yet deployed to some environment.

Common errors:

| Message | Fix |
| --- | --- |
| `... does not exist` | The job (Lambda / Task Definition / cluster) does not exist in that environment yet. Deploy it, or set `enabled: false` for that environment |
| `... must have the tag job-jockey:managed=true` | Add the tag to the Lambda / Task Definition |
| `must be in account ... and region ...` | The ARN has the wrong account or region. Write the account ID as `${AWS_ACCOUNT_ID}` |
| `secret "..." does not exist` | Create the destination's secret in that environment |
| `task role ... must be under the IAM path /job-jockey/` (same for `execution role`) | Use a role under `/job-jockey/` in the Task Definition (the role must be recreated. An IAM path cannot be changed later) |
| `... is one of job-jockey's own roles` | Roles under `/job-jockey/system/` cannot be used. Create a separate role for the job |
| `... must be a role of account ...` | Roles from another account cannot be used. Create the role in that environment's account |

## 6. Merge

- Merging to main applies the change to dev automatically.
- For stg / prd, run the `deploy` workflow by hand (requires approval).
- The result (changed resources and fields) is shown in the workflow summary and in the console's audit log (`/audit`).

## 7. Check that it works

1. Open `/jobs/<job name>` in the console and check that the definition and schedules are shown.
2. Run it once from the manual run form (requires the `operator` role).
3. On the execution details (`/executions/<id>`), check the status, input and output, errors, and logs. Logs follow while the execution runs.

Scheduled executions start at the next scheduled time.

## Changing, pausing, or deleting a job

All of these are done with a PR that changes `config/`. They cannot be done from the console or the API.
- **Change the definition**: Edit the YAML. The new definition is used from the next execution (running executions keep the definition they started with).
- **Pause**: Set `enabled: false` on the schedule. The same applies in an emergency. To stop a running execution, use the stop button in the console.
- **Delete**: Delete the YAML. The schedules are deleted and the job disappears from the list, but its execution history remains.
- **Rename**: This deletes the job with the old name and creates a job with the new name. Past execution history stays with the old job.
