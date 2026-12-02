# Using the console

English | [日本語](usage.ja.md)

How to use the job-jockey console: finding jobs and pipelines, running them by hand, following what they did, stopping them, and turning a schedule on for a while. It is written for the people who run and watch jobs. To add or change a job, see [adding-a-job.md](adding-a-job.md) and [config.md](config.md).

The screenshots come from a local environment with the sample config (the jobs `extract` and `load`, and the pipeline `sample-etl`). `pnpm docs:screenshots` takes them again (see [Updating the screenshots](#updating-the-screenshots)).

## 1. Before you start

### 1.1 Signing in

Open the console's URL (for example `https://jobs.example.com`) and sign in with your Google Workspace account. You are sent back to the page you opened, so links to an execution or a job can be shared as they are. Your name and role are shown at the top right; **Logout** signs you out.

The console can be reached only from the networks your organization allows (office, VPN, and so on).

### 1.2 Roles

What you can do depends on your role, which comes from your Google Workspace group.

| Role       | Can do |
| ---------- | ------ |
| `viewer`   | See every screen: jobs, pipelines, history, logs, the audit log |
| `operator` | Everything a viewer can, plus run jobs and pipelines by hand, re-run, stop, retry pipeline runs, and activate schedules |

Without either role, every screen shows `GET /me failed: 403`. Ask the administrators of job-jockey to add you to the group.

For a viewer, the run form is replaced by this note, and the Stop, Re-run, Retry and Activate buttons are not shown:

![The run form as a viewer sees it](images/console/run-viewer.png)

### 1.3 What the console does not change

Definitions (jobs, pipelines, schedules, notifications) are changed only by pull requests to the config files, never from the console. The console can only run, stop, retry, and activate schedules for a while. In particular:

- **Pausing a schedule**, even in an emergency, is done with `enabled: false` in a pull request.
- **A manual run's overrides** apply to that run only; the definition does not change.
- **Activating a schedule** (2.4) turns a disabled schedule on for a limited time. It stops by itself, and the definition does not change.

### 1.4 Statuses

Executions (one run of a job), pipeline runs and pipeline nodes have these statuses:

| Status            | Meaning |
| ----------------- | ------- |
| `PENDING`         | Waiting for a free slot (the `queue` concurrency policy) |
| `RUNNING`         | Running |
| `SUCCEEDED`       | Finished successfully |
| `FAILED`          | Failed (after all retries) |
| `TIMED_OUT`       | Ran past its timeout and was stopped |
| `ABORTED`         | Stopped by a person, or stopped along with its pipeline run |
| `SKIPPED`         | Not run because the concurrency limit was reached (the `skip` policy, or `queue` after waiting too long) |
| `UPSTREAM_FAILED` | Pipeline nodes only: not run because a node it depends on did not succeed |

Times are shown in your browser's time zone. Pages with something running or pending reload by themselves every few seconds.

## 2. Jobs

### 2.1 The list of jobs

**Jobs** (the first screen after signing in) lists every job with its runner (`lambda` / `ecs`), owner team, schedules and description. A job with executions running or waiting shows a badge such as **1 running**; the badge opens those executions.

![The list of jobs](images/console/jobs.png)

### 2.2 A job

Clicking a job's name opens its page:

- **Definition**: owner, runner, timeout, retries, concurrency, notifications, log group, and the fields a manual run may override (**Manual overrides**). **Target** is the Lambda function or ECS task it runs, and **Input** is the JSON it receives.
- **Schedules**: each schedule's expression, time zone, whether it is enabled, and the input it adds. When a schedule allows activation, an **Activation** column is shown (see 2.4).
- **Run**: the manual run form (operators only, see 2.3).
- **Recent executions**: a chart of how long the last 20 executions took, and the list. Each point of the chart opens its execution. **All executions** opens the history filtered to this job.

![A job](images/console/job.png)

**Show config file** shows the definition as it was applied (variables replaced, defaults filled in), and **Copy** copies it. This is a convenient starting point for a pull request that changes the job.

![A job's config file](images/console/job-config.png)

### 2.3 Running a job by hand

Operators can run a job from the **Run** section of its page.

1. If the job allows it (`input` in **Manual overrides**), edit **Input**. It starts as the job's input; what you enter replaces it for this run only (it is not merged). If the job allows `timeoutSeconds`, a **Timeout** field is shown too. Fields left as they are are not sent as overrides.
2. Click **Run now**. The new execution opens.

The input must be a JSON object. A job with no overridable fields shows "Runs with the defaults" and runs as defined. Clicking twice, or resending after a network error, starts only one execution.

The concurrency setting applies to manual runs too: with `skip`, a manual run while the job is at its limit ends as `SKIPPED`; with `queue`, it waits as `PENDING`.

### 2.4 Activating a schedule for a while

A disabled schedule whose config has `activation: { maxMinutes: ... }` ([config.md](config.md)) can be turned on for a limited time, for example to run a demo job every minute during 30 minutes of QA. Its **Activation** column shows:

- For operators: **Minutes (up to N)**, starting at the maximum, and **Activate**. Change the minutes if you need less, and click **Activate**. Viewers see "up to N minutes".
- While it is active: **active until HH:MM** (hover for the date and who activated it), and, for operators, **Stop**, which ends it now after a confirmation.
- "—" for an enabled schedule, which runs anyway.

The schedule runs as if it were enabled until then, and stops by itself. Its runs are ordinary scheduled runs (`schedule <name>` in **Trigger**), with the usual concurrency, notifications, and history. To change how long it runs, stop it and activate it again (through the API, activating an active schedule starts over from then). The definition does not change: **Enabled** stays "no". Activations and stops are recorded in the audit log.

Pipeline schedules work the same way (4.2).

## 3. Executions

### 3.1 The history of executions

**Executions** lists every execution, newest first: scheduled, manual, and those started by pipelines. Narrow it with **Job** and **Status**; the filters are kept in the address, so a filtered list can be bookmarked or shared. **Refresh** reloads it, and **Older** / **Newest** page through it.

**Trigger** shows how an execution started: `schedule <name>`, `manual (user:<name>)` (or `client:<id>` for a program calling the API), or `pipeline node <node>`.

![The history of executions](images/console/executions.png)

### 3.2 An execution

Clicking an execution's ID opens it. The header shows the job and the status, and the page has:

- **Summary**: the execution ID, the trace (a link to the tracing backend, when one is configured), the trigger, the pipeline run it belongs to, the scheduled time, start and finish times, duration and timeout.
- **Attempts**: each attempt (when the job retries), with its status, duration, and error.
- **Input** / **Output**: the JSON the job received and returned. When the run overrode the input, **Overridden for this run** shows the override.
- **Logs**: the job's logs, newest at the bottom. **Load older** reads further back. Up to 5,000 lines are kept on the page.

![A finished execution](images/console/execution.png)

A failed execution shows its error at the top, and the error of each attempt in **Attempts**:

![A failed execution](images/console/execution-failed.png)

Logs of Lambda jobs: after an execution succeeded, only its own lines are shown. Otherwise (a failed attempt, or still running) the logs are the function's lines between the execution's start and end, so lines of other invocations of the same function can appear. Logging in JSON with the execution ID (`context.executionId` of the event the job receives, see [adding-a-job.md](adding-a-job.md)) makes them easy to tell apart.

### 3.3 Stopping a running execution

While an execution is `RUNNING` or `PENDING`, operators see **Stop**. After confirming, the execution is stopped and becomes `ABORTED`. While it runs, the page reloads every few seconds and new log lines are added as they arrive.

![A running execution](images/console/execution-running.png)

Stopping is not notified to Slack (`ABORTED` is never notified).

### 3.4 Running it again

Once an execution has finished, operators see **Re-run**. It starts a new execution of the same job with the input and timeout this execution used. If the job no longer allows overriding one of them, the confirmation says so and the job's current value is used instead.

## 4. Pipelines

A pipeline runs several jobs in dependency order: the nodes of a pipeline are jobs, and a node starts when the nodes it depends on have finished, according to its trigger rule (`all_success`, `all_done`, `one_failed`).

### 4.1 The list of pipelines

**Pipelines** lists every pipeline with its owner, schedules and description, with the same running/pending badge as jobs.

![The list of pipelines](images/console/pipelines.png)

### 4.2 A pipeline

A pipeline's page shows:

- **Nodes**: the graph of nodes (dependencies run left to right) and a table with each node's job, dependencies, trigger rule, and input. The job names link to the jobs.
- **Definition**: owner, timeout for the whole run, concurrency, notifications, overridable fields, and **Show config file**.
- **Schedules** (including activation, see 2.4) and **Run**, as for a job.
- **Recent runs**: a chart and list of the last 20 runs.

![A pipeline](images/console/pipeline.png)

### 4.3 Running a pipeline by hand

**Run now** in the **Run** section starts a run. Unlike a job, the **Input** of a pipeline run is **merged over each node's input** (for every node). For example, `{"date": "2026-01-01"}` adds `date` to the input of every node. The new run opens.

## 5. Pipeline runs

### 5.1 The history of pipeline runs

**Pipeline runs** lists every run, filtered by **Pipeline** and **Status** in the same way as executions.

![The history of pipeline runs](images/console/pipeline-runs.png)

### 5.2 A pipeline run

A run shows its nodes as a graph colored by status. Clicking a node (or its execution ID in the table) opens that node's execution, with its logs. **Summary** has the run's trigger, times, timeout, and the input given to every node.

![A pipeline run that succeeded](images/console/pipeline-run.png)

While a run is going, the page reloads every few seconds. Operators can **Stop** it: running nodes are stopped, and nodes that have not started will not run.

### 5.3 Retrying failed nodes

A run that ended `FAILED`, `TIMED_OUT` or `ABORTED` shows the error and, for operators, **Retry failed nodes**. It starts a new run in which the nodes that succeeded are not run again; only the others (failed, timed out, stopped, or `UPSTREAM_FAILED`) run. The new run links back to the run it retries.

![A failed pipeline run](images/console/pipeline-run-failed.png)

In this example, both `extract` nodes failed, so `load` was not run (`UPSTREAM_FAILED`).

## 6. Audit log

### 6.1 The audit log

**Audit log** records who did what, newest first: manual runs (`execution.start`, `pipeline_run.start`), stops (`execution.stop`, `pipeline_run.stop`), retries (`pipeline_run.retry`), schedule activations (`schedule.activate`, `schedule.deactivate`) and config applies (`config.apply`). Narrow it with **Action**. **Resource** links to the execution, run, job or pipeline (for a schedule), or config revision, and **Detail** shows the overrides and other details.

![The audit log](images/console/audit.png)

### 6.2 A config revision

A `config.apply` entry links to the revision it applied: the git commit, who applied it, when, and each created, updated, or deleted resource with its changed fields (`before → after`). Use it to find when and in which commit a job's definition changed.

![A config revision](images/console/config-revision.png)

## 7. Troubleshooting

| Symptom | What to check |
| ------- | ------------- |
| `GET /me failed: 403` on every screen | You have neither the `viewer` nor the `operator` role. Ask to be added to the group |
| No **Run now** / **Stop** / **Activate** buttons | You are a viewer. Running, stopping and activating need the `operator` role |
| A job's schedule does not fire | Check **Enabled** in **Schedules**. Schedules are changed only by pull requests, or activated for a while (2.4) |
| No **Activate** for a schedule | Its config has no `activation`, or it is enabled already |
| An execution ended `SKIPPED` | The job (or pipeline) was at its concurrency limit. See **Concurrency** in **Definition** |
| An execution or run shows "Archived" | It finished longer ago than the database keeps history (180 days by default), so it was moved to the archive bucket |
| Logs contain lines of other executions | See the note on Lambda logs in 3.2 |

## Updating the screenshots

The screenshots in `docs/images/console/` are taken by `e2e/docs/screenshots.spec.ts` on a fresh local stack (Docker is needed, as for `pnpm test:e2e`):

```sh
pnpm docs:screenshots
```

It builds everything, starts the stack, runs a few jobs and pipelines so that every screen has something to show, and overwrites the images. Run it after changing the console's screens, and commit the images with the change.
