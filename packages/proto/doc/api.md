# Job Jockey API v1

<!-- Generated from packages/proto/proto by `pnpm proto:generate`. Do not edit. -->

## Conventions

- Every path below is under `/api/v1`. `GET /api/v1/health` (no authentication, JSON
  `{"status":"ok"}`) is a liveness check and is not part of this reference.
- Authenticate with `Authorization: Bearer <access token>` (Cognito). Users get permissions from
  their roles (`viewer`: read; `operator`: read, execute), M2M clients from their scopes
  (`job-jockey/read`, `job-jockey/execute`).
- `POST` requests send the hex SHA-256 of their body in `x-amz-content-sha256` (CloudFront signs
  them to the API but cannot hash bodies); without it, or when it does not match, they are a 403.
  The generated clients send it.
- Bodies are binary protobuf (`application/x-protobuf`) or the protobuf JSON form
  (`application/json`). Responses are binary when `Accept` lists `application/x-protobuf`, and
  JSON otherwise.
- `GET` requests take their fields from the path and the query string, whose keys are the JSON
  field names (`?nextToken=`, `?status=EXECUTION_STATUS_FAILED`); an unknown key is a 400.
  `POST` requests take them from the body; a field in the path wins over the body.
- Errors are an [Error](#Error) with the status: 400 (invalid request, including the rules
  below), 401, 403, 404, 409 (conflict), 410 (archived), 415 (unsupported Content-Type), 503
  (could not start), 500.
- Runs and retries accept `Idempotency-Key` (1 to 255 characters): repeating a request with the
  same key returns the first response; a different request with the key is a 400, and 409 while
  the first is in progress.
- Clients should ignore fields they do not know; new fields are added without a new version.

## Endpoints

| Method | Path | Permission | RPC |
| --- | --- | --- | --- |
| GET | `/api/v1/audit-logs` | read | [AuditService.ListAuditLogs](#AuditService.ListAuditLogs) |
| GET | `/api/v1/config/revisions` | read | [AuditService.ListConfigRevisions](#AuditService.ListConfigRevisions) |
| GET | `/api/v1/config/revisions/{id}` | read | [AuditService.GetConfigRevision](#AuditService.GetConfigRevision) |
| POST | `/api/v1/jobs/{name}/runs` | execute | [ExecutionService.RunJob](#ExecutionService.RunJob) |
| GET | `/api/v1/executions` | read | [ExecutionService.ListExecutions](#ExecutionService.ListExecutions) |
| GET | `/api/v1/executions/{id}` | read | [ExecutionService.GetExecution](#ExecutionService.GetExecution) |
| POST | `/api/v1/executions/{id}/stop` | execute | [ExecutionService.StopExecution](#ExecutionService.StopExecution) |
| GET | `/api/v1/executions/{id}/logs` | read | [ExecutionService.GetExecutionLogs](#ExecutionService.GetExecutionLogs) |
| GET | `/api/v1/jobs` | read | [JobService.ListJobs](#JobService.ListJobs) |
| GET | `/api/v1/jobs/{name}` | read | [JobService.GetJob](#JobService.GetJob) |
| GET | `/api/v1/schedules` | read | [JobService.ListSchedules](#JobService.ListSchedules) |
| POST | `/api/v1/jobs/{name}/schedules/{schedule}/activations` | execute | [JobService.ActivateJobSchedule](#JobService.ActivateJobSchedule) |
| POST | `/api/v1/jobs/{name}/schedules/{schedule}/activations/stop` | execute | [JobService.StopJobScheduleActivation](#JobService.StopJobScheduleActivation) |
| GET | `/api/v1/me` | read | [MeService.GetMe](#MeService.GetMe) |
| GET | `/api/v1/pipelines` | read | [PipelineService.ListPipelines](#PipelineService.ListPipelines) |
| GET | `/api/v1/pipelines/{name}` | read | [PipelineService.GetPipeline](#PipelineService.GetPipeline) |
| POST | `/api/v1/pipelines/{name}/runs` | execute | [PipelineService.RunPipeline](#PipelineService.RunPipeline) |
| GET | `/api/v1/pipeline-runs` | read | [PipelineService.ListPipelineRuns](#PipelineService.ListPipelineRuns) |
| GET | `/api/v1/pipeline-runs/{id}` | read | [PipelineService.GetPipelineRun](#PipelineService.GetPipelineRun) |
| POST | `/api/v1/pipeline-runs/{id}/stop` | execute | [PipelineService.StopPipelineRun](#PipelineService.StopPipelineRun) |
| POST | `/api/v1/pipeline-runs/{id}/retry` | execute | [PipelineService.RetryPipelineRun](#PipelineService.RetryPipelineRun) |
| POST | `/api/v1/pipelines/{name}/schedules/{schedule}/activations` | execute | [PipelineService.ActivatePipelineSchedule](#PipelineService.ActivatePipelineSchedule) |
| POST | `/api/v1/pipelines/{name}/schedules/{schedule}/activations/stop` | execute | [PipelineService.StopPipelineScheduleActivation](#PipelineService.StopPipelineScheduleActivation) |

## Services

### AuditService

<a id="AuditService.ListAuditLogs"></a>
#### ListAuditLogs

`GET /api/v1/audit-logs` · permission `read` · 200 on success

Manual runs, stops, retries and config applies, newest first.

Request: [ListAuditLogsRequest](#ListAuditLogsRequest) · Response: [ListAuditLogsResponse](#ListAuditLogsResponse)

<a id="AuditService.ListConfigRevisions"></a>
#### ListConfigRevisions

`GET /api/v1/config/revisions` · permission `read` · 200 on success

Request: [ListConfigRevisionsRequest](#ListConfigRevisionsRequest) · Response: [ListConfigRevisionsResponse](#ListConfigRevisionsResponse)

<a id="AuditService.GetConfigRevision"></a>
#### GetConfigRevision

`GET /api/v1/config/revisions/{id}` · permission `read` · 200 on success

Request: [GetConfigRevisionRequest](#GetConfigRevisionRequest) · Response: [GetConfigRevisionResponse](#GetConfigRevisionResponse)

### ExecutionService

<a id="ExecutionService.RunJob"></a>
#### RunJob

`POST /api/v1/jobs/{name}/runs` · permission `execute` · 202 on success

Accepts the Idempotency-Key header. 409 while a request with the same key is in progress, 503 when the job could not be started.

Request: [RunJobRequest](#RunJobRequest) · Response: [RunJobResponse](#RunJobResponse)

<a id="ExecutionService.ListExecutions"></a>
#### ListExecutions

`GET /api/v1/executions` · permission `read` · 200 on success

Request: [ListExecutionsRequest](#ListExecutionsRequest) · Response: [ListExecutionsResponse](#ListExecutionsResponse)

<a id="ExecutionService.GetExecution"></a>
#### GetExecution

`GET /api/v1/executions/{id}` · permission `read` · 200 on success

410 when the execution finished longer ago than the database keeps them and was moved to the archive bucket.

Request: [GetExecutionRequest](#GetExecutionRequest) · Response: [GetExecutionResponse](#GetExecutionResponse)

<a id="ExecutionService.StopExecution"></a>
#### StopExecution

`POST /api/v1/executions/{id}/stop` · permission `execute` · 202 on success

409 when the execution has already finished.

Request: [StopExecutionRequest](#StopExecutionRequest) · Response: [StopExecutionResponse](#StopExecutionResponse)

<a id="ExecutionService.GetExecutionLogs"></a>
#### GetExecutionLogs

`GET /api/v1/executions/{id}/logs` · permission `read` · 200 on success

Request: [GetExecutionLogsRequest](#GetExecutionLogsRequest) · Response: [GetExecutionLogsResponse](#GetExecutionLogsResponse)

### JobService

<a id="JobService.ListJobs"></a>
#### ListJobs

`GET /api/v1/jobs` · permission `read` · 200 on success

Request: [ListJobsRequest](#ListJobsRequest) · Response: [ListJobsResponse](#ListJobsResponse)

<a id="JobService.GetJob"></a>
#### GetJob

`GET /api/v1/jobs/{name}` · permission `read` · 200 on success

Request: [GetJobRequest](#GetJobRequest) · Response: [GetJobResponse](#GetJobResponse)

<a id="JobService.ListSchedules"></a>
#### ListSchedules

`GET /api/v1/schedules` · permission `read` · 200 on success

Request: [ListSchedulesRequest](#ListSchedulesRequest) · Response: [ListSchedulesResponse](#ListSchedulesResponse)

<a id="JobService.ActivateJobSchedule"></a>
#### ActivateJobSchedule

`POST /api/v1/jobs/{name}/schedules/{schedule}/activations` · permission `execute` · 200 on success

400 when the schedule's config has no activation, or the schedule is enabled. The schedule itself does not change; it runs until the returned activeUntil, then stops on its own.

Request: [ActivateJobScheduleRequest](#ActivateJobScheduleRequest) · Response: [ActivateJobScheduleResponse](#ActivateJobScheduleResponse)

<a id="JobService.StopJobScheduleActivation"></a>
#### StopJobScheduleActivation

`POST /api/v1/jobs/{name}/schedules/{schedule}/activations/stop` · permission `execute` · 200 on success

Ends the activation now. 409 when the schedule is not activated.

Request: [StopJobScheduleActivationRequest](#StopJobScheduleActivationRequest) · Response: [StopJobScheduleActivationResponse](#StopJobScheduleActivationResponse)

### MeService

<a id="MeService.GetMe"></a>
#### GetMe

`GET /api/v1/me` · permission `read` · 200 on success

Request: [GetMeRequest](#GetMeRequest) · Response: [GetMeResponse](#GetMeResponse)

### PipelineService

<a id="PipelineService.ListPipelines"></a>
#### ListPipelines

`GET /api/v1/pipelines` · permission `read` · 200 on success

Request: [ListPipelinesRequest](#ListPipelinesRequest) · Response: [ListPipelinesResponse](#ListPipelinesResponse)

<a id="PipelineService.GetPipeline"></a>
#### GetPipeline

`GET /api/v1/pipelines/{name}` · permission `read` · 200 on success

Request: [GetPipelineRequest](#GetPipelineRequest) · Response: [GetPipelineResponse](#GetPipelineResponse)

<a id="PipelineService.RunPipeline"></a>
#### RunPipeline

`POST /api/v1/pipelines/{name}/runs` · permission `execute` · 202 on success

Accepts the Idempotency-Key header. The run may come back SKIPPED by the concurrency policy.

Request: [RunPipelineRequest](#RunPipelineRequest) · Response: [RunPipelineResponse](#RunPipelineResponse)

<a id="PipelineService.ListPipelineRuns"></a>
#### ListPipelineRuns

`GET /api/v1/pipeline-runs` · permission `read` · 200 on success

Request: [ListPipelineRunsRequest](#ListPipelineRunsRequest) · Response: [ListPipelineRunsResponse](#ListPipelineRunsResponse)

<a id="PipelineService.GetPipelineRun"></a>
#### GetPipelineRun

`GET /api/v1/pipeline-runs/{id}` · permission `read` · 200 on success

410 when the pipeline run finished longer ago than the database keeps them and was moved to the archive bucket.

Request: [GetPipelineRunRequest](#GetPipelineRunRequest) · Response: [GetPipelineRunResponse](#GetPipelineRunResponse)

<a id="PipelineService.StopPipelineRun"></a>
#### StopPipelineRun

`POST /api/v1/pipeline-runs/{id}/stop` · permission `execute` · 202 on success

Stops the running nodes; nodes that have not started will not run. 409 when already finished.

Request: [StopPipelineRunRequest](#StopPipelineRunRequest) · Response: [StopPipelineRunResponse](#StopPipelineRunResponse)

<a id="PipelineService.RetryPipelineRun"></a>
#### RetryPipelineRun

`POST /api/v1/pipeline-runs/{id}/retry` · permission `execute` · 202 on success

Runs a failed, timed out or stopped run again as a new run, except the nodes that succeeded. Accepts the Idempotency-Key header. 409 while running or when it succeeded.

Request: [RetryPipelineRunRequest](#RetryPipelineRunRequest) · Response: [RetryPipelineRunResponse](#RetryPipelineRunResponse)

<a id="PipelineService.ActivatePipelineSchedule"></a>
#### ActivatePipelineSchedule

`POST /api/v1/pipelines/{name}/schedules/{schedule}/activations` · permission `execute` · 200 on success

400 when the schedule's config has no activation, or the schedule is enabled. The schedule itself does not change; it runs until the returned activeUntil, then stops on its own.

Request: [ActivatePipelineScheduleRequest](#ActivatePipelineScheduleRequest) · Response: [ActivatePipelineScheduleResponse](#ActivatePipelineScheduleResponse)

<a id="PipelineService.StopPipelineScheduleActivation"></a>
#### StopPipelineScheduleActivation

`POST /api/v1/pipelines/{name}/schedules/{schedule}/activations/stop` · permission `execute` · 200 on success

Ends the activation now. 409 when the schedule is not activated.

Request: [StopPipelineScheduleActivationRequest](#StopPipelineScheduleActivationRequest) · Response: [StopPipelineScheduleActivationResponse](#StopPipelineScheduleActivationResponse)

## Messages

<a id="ActivateJobScheduleRequest"></a>
### ActivateJobScheduleRequest

The body of POST /jobs/{name}/schedules/{schedule}/activations; `name` and `schedule` come from the path. Runs a disabled schedule from now for `minutes`, at most its activation.maxMinutes (docs/config.md). Activating it again while it runs starts over from now.

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `name` | string | pattern `^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$` |  |
| `schedule` | string | pattern `^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$` |  |
| `minutes` | int32 | lte 1440, gte 1 |  |

<a id="ActivateJobScheduleResponse"></a>
### ActivateJobScheduleResponse

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `schedule` | [Schedule](#Schedule) |  |  |

<a id="ActivatePipelineScheduleRequest"></a>
### ActivatePipelineScheduleRequest

The body of POST /pipelines/{name}/schedules/{schedule}/activations; `name` and `schedule` come from the path. Runs a disabled schedule from now for `minutes`, at most its activation.maxMinutes (docs/config.md). Activating it again while it runs starts over from now.

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `name` | string | pattern `^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$` |  |
| `schedule` | string | pattern `^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$` |  |
| `minutes` | int32 | lte 1440, gte 1 |  |

<a id="ActivatePipelineScheduleResponse"></a>
### ActivatePipelineScheduleResponse

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `schedule` | [Schedule](#Schedule) |  |  |

<a id="AuditLog"></a>
### AuditLog

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `id` | string |  |  |
| `at` | Timestamp (RFC 3339 string in JSON) |  |  |
| `actor` | string |  | e.g. "user:google_alice". |
| `actorType` | [ActorType](#ActorType) |  |  |
| `action` | string |  | e.g. "execution.start". A string rather than an enum so that new actions need no API change. |
| `resourceType` | string |  |  |
| `resourceId` | string |  | Optional. |
| `detail` | any JSON value |  |  |

<a id="Concurrency"></a>
### Concurrency

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `policy` | [ConcurrencyPolicy](#ConcurrencyPolicy) |  |  |
| `max` | int32 |  |  |
| `maxWaitSeconds` | int32 |  | Optional. Only with CONCURRENCY_POLICY_QUEUE. |

<a id="ConfigRevision"></a>
### ConfigRevision

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `id` | string |  |  |
| `gitSha` | string |  |  |
| `appliedBy` | string |  |  |
| `appliedAt` | Timestamp (RFC 3339 string in JSON) |  |  |
| `changes` | [ConfigRevision.Change](#ConfigRevision.Change)[] |  |  |

<a id="ConfigRevision.Change"></a>
### ConfigRevision.Change

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `kind` | [ConfigRevision.Kind](#ConfigRevision.Kind) |  |  |
| `name` | string |  |  |
| `action` | [ConfigRevision.Action](#ConfigRevision.Action) |  |  |
| `fields` | [ConfigRevision.FieldChange](#ConfigRevision.FieldChange)[] |  |  |

<a id="ConfigRevision.FieldChange"></a>
### ConfigRevision.FieldChange

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `field` | string |  |  |
| `before` | any JSON value |  |  |
| `after` | any JSON value |  |  |

<a id="Error"></a>
### Error

The body of every non-2xx response.

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `message` | string |  |  |

<a id="ErrorInfo"></a>
### ErrorInfo

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `error` | string |  |  |
| `cause` | string |  | Optional. |

<a id="Execution"></a>
### Execution

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `id` | string |  |  |
| `job` | string |  |  |
| `trigger` | [Trigger](#Trigger) |  |  |
| `triggeredBy` | string |  |  |
| `schedule` | string |  | Optional. |
| `pipelineRunId` | string |  | Optional. |
| `nodeId` | string |  | Optional. |
| `status` | [ExecutionStatus](#ExecutionStatus) |  |  |
| `override` | object (any JSON object) |  | Unset when the run was not started with overrides. |
| `input` | object (any JSON object) |  |  |
| `timeoutSeconds` | int32 |  | Optional. |
| `error` | [ErrorInfo](#ErrorInfo) |  |  |
| `output` | any JSON value |  | Whatever the job returned; unset until it succeeds. |
| `attempts` | [Execution.Attempt](#Execution.Attempt)[] |  |  |
| `scheduledAt` | Timestamp (RFC 3339 string in JSON) |  |  |
| `queuedAt` | Timestamp (RFC 3339 string in JSON) |  |  |
| `startedAt` | Timestamp (RFC 3339 string in JSON) |  |  |
| `finishedAt` | Timestamp (RFC 3339 string in JSON) |  |  |
| `createdAt` | Timestamp (RFC 3339 string in JSON) |  |  |
| `traceId` | string |  | The OpenTelemetry trace of the execution (that of its pipeline run for a node), computed from the ids (docs/design.md §2.11). |

<a id="Execution.Attempt"></a>
### Execution.Attempt

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `attempt` | int32 |  |  |
| `status` | [ExecutionStatus](#ExecutionStatus) |  | SUCCEEDED, FAILED or TIMED_OUT. |
| `startedAt` | Timestamp (RFC 3339 string in JSON) |  |  |
| `finishedAt` | Timestamp (RFC 3339 string in JSON) |  |  |
| `error` | [ErrorInfo](#ErrorInfo) |  |  |
| `requestId` | string |  | Optional. |
| `taskArn` | string |  | Optional. |

<a id="GetConfigRevisionRequest"></a>
### GetConfigRevisionRequest

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `id` | string | uuid |  |

<a id="GetConfigRevisionResponse"></a>
### GetConfigRevisionResponse

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `revision` | [ConfigRevision](#ConfigRevision) |  |  |

<a id="GetExecutionLogsRequest"></a>
### GetExecutionLogsRequest

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `id` | string | uuid |  |
| `nextToken` | string |  | Optional. |
| `since` | Timestamp (RFC 3339 string in JSON) |  | Only events at or after this time. |
| `tail` | bool |  | The last events (up to 50) instead of the first ones. Read older ones with older_token. |
| `olderToken` | string |  | Optional. Read the events before the ones that returned it. Not combined with the other options. |

<a id="GetExecutionLogsResponse"></a>
### GetExecutionLogsResponse

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `events` | [GetExecutionLogsResponse.LogEvent](#GetExecutionLogsResponse.LogEvent)[] |  |  |
| `nextToken` | string |  | Optional. Pass back to read more. Unset when caught up. |
| `running` | bool |  | While true, poll again with `since` to follow the logs. |
| `olderToken` | string |  | Optional. Pass back as older_token to read the events before these (tail and older_token reads). Unset when there are none. |

<a id="GetExecutionLogsResponse.LogEvent"></a>
### GetExecutionLogsResponse.LogEvent

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `timestamp` | Timestamp (RFC 3339 string in JSON) |  |  |
| `message` | string |  |  |

<a id="GetExecutionRequest"></a>
### GetExecutionRequest

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `id` | string | uuid |  |

<a id="GetExecutionResponse"></a>
### GetExecutionResponse

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `execution` | [Execution](#Execution) |  |  |

<a id="GetJobRequest"></a>
### GetJobRequest

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `name` | string | pattern `^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$` |  |

<a id="GetJobResponse"></a>
### GetJobResponse

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `job` | [Job](#Job) |  |  |

<a id="GetMeRequest"></a>
### GetMeRequest

No fields.

<a id="GetMeResponse"></a>
### GetMeResponse

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `me` | [Me](#Me) |  |  |

<a id="GetPipelineRequest"></a>
### GetPipelineRequest

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `name` | string | pattern `^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$` |  |

<a id="GetPipelineResponse"></a>
### GetPipelineResponse

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `pipeline` | [Pipeline](#Pipeline) |  |  |

<a id="GetPipelineRunRequest"></a>
### GetPipelineRunRequest

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `id` | string | uuid |  |

<a id="GetPipelineRunResponse"></a>
### GetPipelineRunResponse

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `run` | [PipelineRun](#PipelineRun) |  |  |

<a id="HttpRule"></a>
### HttpRule

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `method` | [HttpMethod](#HttpMethod) |  |  |
| `path` | string |  | Relative to /api/v1. `{field}` binds a field of the request message. |
| `successStatus` | int32 |  | Status of a successful response; 200 when unset. |

<a id="Job"></a>
### Job

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `name` | string |  |  |
| `description` | string |  | Optional. |
| `ownerTeam` | string |  |  |
| `lambda` | [Job.LambdaTarget](#Job.LambdaTarget) |  | One of `target`. |
| `ecs` | [Job.EcsTarget](#Job.EcsTarget) |  | One of `target`. |
| `input` | object (any JSON object) |  |  |
| `timeoutSeconds` | int32 |  |  |
| `retry` | [Job.Retry](#Job.Retry) |  |  |
| `concurrency` | [Concurrency](#Concurrency) |  |  |
| `notifications` | [Notification](#Notification)[] |  |  |
| `manualRun` | [ManualRun](#ManualRun) |  |  |
| `logGroup` | string |  | Optional. |
| `schedules` | [Schedule](#Schedule)[] |  |  |
| `updatedAt` | Timestamp (RFC 3339 string in JSON) |  |  |
| `runningCount` | int32 |  | Executions of the job that are running now, and that have not started yet (PENDING). |
| `pendingCount` | int32 |  |  |

<a id="Job.EcsTarget"></a>
### Job.EcsTarget

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `clusterArn` | string |  |  |
| `taskDefinitionArn` | string |  |  |
| `containerName` | string |  |  |
| `subnets` | string[] |  |  |
| `securityGroups` | string[] |  |  |
| `assignPublicIp` | bool |  |  |

<a id="Job.LambdaTarget"></a>
### Job.LambdaTarget

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `functionArn` | string |  |  |

<a id="Job.Retry"></a>
### Job.Retry

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `maxAttempts` | int32 |  |  |
| `intervalSeconds` | int32 |  |  |
| `backoffRate` | double |  |  |

<a id="ListAuditLogsRequest"></a>
### ListAuditLogsRequest

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `action` | string |  | Optional. |
| `actor` | string |  | Optional. |
| `resourceId` | string |  | Optional. |
| `cursor` | string | uuid | Optional. Lists return `nextCursor`, unset on the last page; pass it back as `cursor`. |
| `limit` | int32 | lte 200, gte 1 | Optional. 50 when unset. |

<a id="ListAuditLogsResponse"></a>
### ListAuditLogsResponse

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `items` | [AuditLog](#AuditLog)[] |  |  |
| `nextCursor` | string |  | Optional. |

<a id="ListConfigRevisionsRequest"></a>
### ListConfigRevisionsRequest

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `cursor` | string | uuid | Optional. Lists return `nextCursor`, unset on the last page; pass it back as `cursor`. |
| `limit` | int32 | lte 200, gte 1 | Optional. 50 when unset. |

<a id="ListConfigRevisionsResponse"></a>
### ListConfigRevisionsResponse

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `items` | [ConfigRevision](#ConfigRevision)[] |  |  |
| `nextCursor` | string |  | Optional. |

<a id="ListExecutionsRequest"></a>
### ListExecutionsRequest

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `job` | string |  | Optional. |
| `status` | [ExecutionStatus](#ExecutionStatus) | definedOnly |  |
| `from` | Timestamp (RFC 3339 string in JSON) |  |  |
| `to` | Timestamp (RFC 3339 string in JSON) |  |  |
| `cursor` | string | uuid | Optional. Lists return `nextCursor`, unset on the last page; pass it back as `cursor`. |
| `limit` | int32 | lte 200, gte 1 | Optional. 50 when unset. |

<a id="ListExecutionsResponse"></a>
### ListExecutionsResponse

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `items` | [Execution](#Execution)[] |  |  |
| `nextCursor` | string |  | Optional. |

<a id="ListJobsRequest"></a>
### ListJobsRequest

No fields.

<a id="ListJobsResponse"></a>
### ListJobsResponse

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `items` | [Job](#Job)[] |  |  |

<a id="ListPipelineRunsRequest"></a>
### ListPipelineRunsRequest

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `pipeline` | string |  | Optional. |
| `status` | [ExecutionStatus](#ExecutionStatus) | definedOnly |  |
| `cursor` | string | uuid | Optional. Lists return `nextCursor`, unset on the last page; pass it back as `cursor`. |
| `limit` | int32 | lte 200, gte 1 | Optional. 50 when unset. |

<a id="ListPipelineRunsResponse"></a>
### ListPipelineRunsResponse

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `items` | [PipelineRun](#PipelineRun)[] |  |  |
| `nextCursor` | string |  | Optional. |

<a id="ListPipelinesRequest"></a>
### ListPipelinesRequest

No fields.

<a id="ListPipelinesResponse"></a>
### ListPipelinesResponse

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `items` | [Pipeline](#Pipeline)[] |  |  |

<a id="ListSchedulesRequest"></a>
### ListSchedulesRequest

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `targetType` | [ScheduleTargetType](#ScheduleTargetType) | definedOnly |  |
| `target` | string |  | Optional. |

<a id="ListSchedulesResponse"></a>
### ListSchedulesResponse

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `items` | [Schedule](#Schedule)[] |  |  |

<a id="ManualRun"></a>
### ManualRun

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `overridable` | [OverridableField](#OverridableField)[] |  |  |

<a id="Me"></a>
### Me

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `user` | [Me.User](#Me.User) |  | One of `principal`. |
| `client` | [Me.Client](#Me.Client) |  | One of `principal`. |

<a id="Me.Client"></a>
### Me.Client

A machine client authenticated by the client_credentials grant.

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `id` | string |  |  |
| `permissions` | [Permission](#Permission)[] |  |  |

<a id="Me.User"></a>
### Me.User

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `id` | string |  |  |
| `username` | string |  |  |
| `email` | string |  | Optional. |
| `roles` | [Role](#Role)[] |  |  |
| `permissions` | [Permission](#Permission)[] |  |  |

<a id="Node"></a>
### Node

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `id` | string |  |  |
| `job` | string |  |  |
| `dependsOn` | string[] |  |  |
| `triggerRule` | [TriggerRule](#TriggerRule) |  |  |
| `input` | object (any JSON object) |  |  |

<a id="Notification"></a>
### Notification

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `on` | [NotificationEvent](#NotificationEvent)[] |  |  |
| `destination` | string |  |  |
| `longRunningAfterSeconds` | int32 |  | Optional. Only with NOTIFICATION_EVENT_LONG_RUNNING. |

<a id="Pipeline"></a>
### Pipeline

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `name` | string |  |  |
| `description` | string |  | Optional. |
| `ownerTeam` | string |  |  |
| `nodes` | [Node](#Node)[] |  |  |
| `timeoutSeconds` | int32 |  |  |
| `concurrency` | [Concurrency](#Concurrency) |  |  |
| `notifications` | [Notification](#Notification)[] |  |  |
| `manualRun` | [ManualRun](#ManualRun) |  |  |
| `schedules` | [Schedule](#Schedule)[] |  |  |
| `updatedAt` | Timestamp (RFC 3339 string in JSON) |  |  |
| `runningCount` | int32 |  | Runs of the pipeline that are running now, and that have not started yet (PENDING). |
| `pendingCount` | int32 |  |  |

<a id="PipelineRun"></a>
### PipelineRun

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `id` | string |  |  |
| `pipeline` | string |  |  |
| `trigger` | [Trigger](#Trigger) |  |  |
| `triggeredBy` | string |  |  |
| `schedule` | string |  | Optional. |
| `status` | [ExecutionStatus](#ExecutionStatus) |  |  |
| `retryOf` | string |  | Optional. The run this one retries. |
| `override` | object (any JSON object) |  |  |
| `input` | object (any JSON object) |  | Merged over each node's input (shallow). |
| `timeoutSeconds` | int32 |  |  |
| `error` | [ErrorInfo](#ErrorInfo) |  |  |
| `scheduledAt` | Timestamp (RFC 3339 string in JSON) |  |  |
| `startedAt` | Timestamp (RFC 3339 string in JSON) |  |  |
| `finishedAt` | Timestamp (RFC 3339 string in JSON) |  |  |
| `createdAt` | Timestamp (RFC 3339 string in JSON) |  |  |
| `nodes` | [PipelineRun.RunNode](#PipelineRun.RunNode)[] |  | Empty in ListPipelineRuns; filled by GetPipelineRun and the run, stop and retry RPCs. |
| `traceId` | string |  | The OpenTelemetry trace of the run and its node executions (docs/design.md §2.11). |

<a id="PipelineRun.RunNode"></a>
### PipelineRun.RunNode

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `node` | [Node](#Node) |  |  |
| `status` | [NodeStatus](#NodeStatus) |  |  |
| `executionId` | string |  | Optional. |
| `startedAt` | Timestamp (RFC 3339 string in JSON) |  |  |
| `finishedAt` | Timestamp (RFC 3339 string in JSON) |  |  |

<a id="RetryPipelineRunRequest"></a>
### RetryPipelineRunRequest

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `id` | string | uuid |  |

<a id="RetryPipelineRunResponse"></a>
### RetryPipelineRunResponse

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `run` | [PipelineRun](#PipelineRun) |  | The new run. |

<a id="RunJobRequest"></a>
### RunJobRequest

The body of POST /jobs/{name}/runs; `name` comes from the path. Each override must be listed in the job's manualRun.overridable.

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `name` | string | pattern `^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$` |  |
| `input` | object (any JSON object) |  | Replaces the job's input for this run (not merged over it). |
| `timeoutSeconds` | int32 | lte 31536000, gte 1 | Optional. |

<a id="RunJobResponse"></a>
### RunJobResponse

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `execution` | [Execution](#Execution) |  |  |

<a id="RunPipelineRequest"></a>
### RunPipelineRequest

The body of POST /pipelines/{name}/runs; `name` comes from the path. Each override must be listed in the pipeline's manualRun.overridable.

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `name` | string | pattern `^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$` |  |
| `input` | object (any JSON object) |  | Merged over every node's input (shallow). |
| `timeoutSeconds` | int32 | lte 31536000, gte 1 | Optional. Of the whole run. |

<a id="RunPipelineResponse"></a>
### RunPipelineResponse

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `run` | [PipelineRun](#PipelineRun) |  |  |

<a id="Schedule"></a>
### Schedule

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `targetType` | [ScheduleTargetType](#ScheduleTargetType) |  |  |
| `target` | string |  |  |
| `name` | string |  |  |
| `expression` | string |  | e.g. "cron(0 9 ? * MON-FRI *)" or "rate(5 minutes)". |
| `timezone` | string |  |  |
| `enabled` | bool |  |  |
| `input` | object (any JSON object) |  |  |
| `startAt` | string |  | Optional. RFC 3339, as written in config/. |
| `endAt` | string |  | Optional. |
| `description` | string |  | Optional. |
| `activationMaxMinutes` | int32 |  | Optional. Set when operators may turn the schedule on for a while (activation in config/): for up to this many minutes. |
| `activeUntil` | Timestamp (RFC 3339 string in JSON) |  | While an operator's activation runs the schedule: until when, and who started it. |
| `activatedBy` | string |  | Optional. |

<a id="StopExecutionRequest"></a>
### StopExecutionRequest

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `id` | string | uuid |  |

<a id="StopExecutionResponse"></a>
### StopExecutionResponse

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `execution` | [Execution](#Execution) |  |  |

<a id="StopJobScheduleActivationRequest"></a>
### StopJobScheduleActivationRequest

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `name` | string | pattern `^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$` |  |
| `schedule` | string | pattern `^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$` |  |

<a id="StopJobScheduleActivationResponse"></a>
### StopJobScheduleActivationResponse

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `schedule` | [Schedule](#Schedule) |  |  |

<a id="StopPipelineRunRequest"></a>
### StopPipelineRunRequest

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `id` | string | uuid |  |

<a id="StopPipelineRunResponse"></a>
### StopPipelineRunResponse

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `run` | [PipelineRun](#PipelineRun) |  |  |

<a id="StopPipelineScheduleActivationRequest"></a>
### StopPipelineScheduleActivationRequest

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `name` | string | pattern `^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$` |  |
| `schedule` | string | pattern `^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$` |  |

<a id="StopPipelineScheduleActivationResponse"></a>
### StopPipelineScheduleActivationResponse

| Field | Type | Rules | Description |
| --- | --- | --- | --- |
| `schedule` | [Schedule](#Schedule) |  |  |

## Enums

<a id="ActorType"></a>
### ActorType

| Value | Number | Description |
| --- | --- | --- |
| `ACTOR_TYPE_UNSPECIFIED` | 0 |  |
| `ACTOR_TYPE_USER` | 1 |  |
| `ACTOR_TYPE_CLIENT` | 2 |  |
| `ACTOR_TYPE_CI` | 3 |  |
| `ACTOR_TYPE_SYSTEM` | 4 |  |

<a id="ConcurrencyPolicy"></a>
### ConcurrencyPolicy

| Value | Number | Description |
| --- | --- | --- |
| `CONCURRENCY_POLICY_UNSPECIFIED` | 0 |  |
| `CONCURRENCY_POLICY_ALLOW` | 1 |  |
| `CONCURRENCY_POLICY_SKIP` | 2 |  |
| `CONCURRENCY_POLICY_QUEUE` | 3 |  |

<a id="ConfigRevision.Action"></a>
### ConfigRevision.Action

| Value | Number | Description |
| --- | --- | --- |
| `ACTION_UNSPECIFIED` | 0 |  |
| `ACTION_CREATE` | 1 |  |
| `ACTION_UPDATE` | 2 |  |
| `ACTION_DELETE` | 3 |  |

<a id="ConfigRevision.Kind"></a>
### ConfigRevision.Kind

| Value | Number | Description |
| --- | --- | --- |
| `KIND_UNSPECIFIED` | 0 |  |
| `KIND_DESTINATION` | 1 |  |
| `KIND_JOB` | 2 |  |
| `KIND_PIPELINE` | 3 |  |
| `KIND_SCHEDULE` | 4 |  |

<a id="ExecutionStatus"></a>
### ExecutionStatus

| Value | Number | Description |
| --- | --- | --- |
| `EXECUTION_STATUS_UNSPECIFIED` | 0 |  |
| `EXECUTION_STATUS_PENDING` | 1 |  |
| `EXECUTION_STATUS_RUNNING` | 2 |  |
| `EXECUTION_STATUS_SUCCEEDED` | 3 |  |
| `EXECUTION_STATUS_FAILED` | 4 |  |
| `EXECUTION_STATUS_TIMED_OUT` | 5 |  |
| `EXECUTION_STATUS_ABORTED` | 6 |  |
| `EXECUTION_STATUS_SKIPPED` | 7 |  |

<a id="HttpMethod"></a>
### HttpMethod

| Value | Number | Description |
| --- | --- | --- |
| `HTTP_METHOD_UNSPECIFIED` | 0 |  |
| `HTTP_METHOD_GET` | 1 |  |
| `HTTP_METHOD_POST` | 2 |  |

<a id="NodeStatus"></a>
### NodeStatus

| Value | Number | Description |
| --- | --- | --- |
| `NODE_STATUS_UNSPECIFIED` | 0 |  |
| `NODE_STATUS_PENDING` | 1 |  |
| `NODE_STATUS_RUNNING` | 2 |  |
| `NODE_STATUS_SUCCEEDED` | 3 |  |
| `NODE_STATUS_FAILED` | 4 |  |
| `NODE_STATUS_TIMED_OUT` | 5 |  |
| `NODE_STATUS_ABORTED` | 6 |  |
| `NODE_STATUS_SKIPPED` | 7 |  |
| `NODE_STATUS_UPSTREAM_FAILED` | 8 |  |

<a id="NotificationEvent"></a>
### NotificationEvent

| Value | Number | Description |
| --- | --- | --- |
| `NOTIFICATION_EVENT_UNSPECIFIED` | 0 |  |
| `NOTIFICATION_EVENT_FAILURE` | 1 |  |
| `NOTIFICATION_EVENT_SUCCESS` | 2 |  |
| `NOTIFICATION_EVENT_TIMEOUT` | 3 |  |
| `NOTIFICATION_EVENT_SKIPPED` | 4 |  |
| `NOTIFICATION_EVENT_LONG_RUNNING` | 5 |  |

<a id="OverridableField"></a>
### OverridableField

| Value | Number | Description |
| --- | --- | --- |
| `OVERRIDABLE_FIELD_UNSPECIFIED` | 0 |  |
| `OVERRIDABLE_FIELD_INPUT` | 1 |  |
| `OVERRIDABLE_FIELD_TIMEOUT_SECONDS` | 2 |  |

<a id="Permission"></a>
### Permission

| Value | Number | Description |
| --- | --- | --- |
| `PERMISSION_UNSPECIFIED` | 0 |  |
| `PERMISSION_READ` | 1 |  |
| `PERMISSION_EXECUTE` | 2 |  |

<a id="Role"></a>
### Role

| Value | Number | Description |
| --- | --- | --- |
| `ROLE_UNSPECIFIED` | 0 |  |
| `ROLE_VIEWER` | 1 |  |
| `ROLE_OPERATOR` | 2 |  |

<a id="ScheduleTargetType"></a>
### ScheduleTargetType

| Value | Number | Description |
| --- | --- | --- |
| `SCHEDULE_TARGET_TYPE_UNSPECIFIED` | 0 |  |
| `SCHEDULE_TARGET_TYPE_JOB` | 1 |  |
| `SCHEDULE_TARGET_TYPE_PIPELINE` | 2 |  |

<a id="Trigger"></a>
### Trigger

| Value | Number | Description |
| --- | --- | --- |
| `TRIGGER_UNSPECIFIED` | 0 |  |
| `TRIGGER_SCHEDULED` | 1 |  |
| `TRIGGER_MANUAL` | 2 |  |
| `TRIGGER_PIPELINE` | 3 |  |

<a id="TriggerRule"></a>
### TriggerRule

| Value | Number | Description |
| --- | --- | --- |
| `TRIGGER_RULE_UNSPECIFIED` | 0 |  |
| `TRIGGER_RULE_ALL_SUCCESS` | 1 |  |
| `TRIGGER_RULE_ALL_DONE` | 2 |  |
| `TRIGGER_RULE_ONE_FAILED` | 3 |  |
