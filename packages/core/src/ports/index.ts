// Ports: what the domain logic needs from the cloud (docs/design.md §2.9). The AWS implementations
// are in ../adapters/aws (also used against MiniStack locally); in-memory ones for unit tests are in
// ./memory.ts.

export type ScheduleState = "ENABLED" | "DISABLED";

export type ScheduleSpec = {
  name: string;
  description: string | null;
  expression: string;
  timezone: string;
  state: ScheduleState;
  startAt: string | null;
  endAt: string | null;
  target: {
    arn: string;
    roleArn: string;
    // JSON passed to the target. May contain context attributes like <aws.scheduler.scheduled-time>.
    input: string;
    deadLetterArn: string | null;
    maxRetryAttempts: number;
    maxEventAgeSeconds: number;
  };
};

// EventBridge Scheduler, scoped to the one schedule group this system owns.
export interface ScheduleRegistry {
  list(): Promise<ScheduleSpec[]>;
  create(spec: ScheduleSpec): Promise<void>;
  update(spec: ScheduleSpec): Promise<void>;
  delete(name: string): Promise<void>;
}

// Looks up resources that jobs refer to by ARN (Lambda functions, ECS task definitions and clusters).
export interface ResourceInspector {
  // The resource's tags, or null if it does not exist.
  getTags(arn: string): Promise<Record<string, string> | null>;
  // Where a container of an ECS task definition sends its logs (awslogs driver), or null if it does
  // not use awslogs.
  getContainerLogConfig(
    taskDefinitionArn: string,
    containerName: string,
  ): Promise<{ logGroup: string; streamPrefix: string } | null>;
  // The roles an ECS task definition passes to its tasks, as registered (an ARN or a role name), or
  // null if the task definition does not exist.
  getTaskRoles(
    taskDefinitionArn: string,
  ): Promise<{ taskRoleArn: string | null; executionRoleArn: string | null } | null>;
  // ARNs of the ECS tasks of the task definition's family in the given task group (running or
  // recently stopped).
  listTasksInGroup(clusterArn: string, taskDefinitionArn: string, group: string): Promise<string[]>;
}

export type WorkflowStatus =
  | "RUNNING"
  | "SUCCEEDED"
  | "FAILED"
  | "TIMED_OUT"
  | "ABORTED"
  | "PENDING_REDRIVE";

export type WorkflowExecution = {
  executionArn: string;
  status: WorkflowStatus;
  input: string | null;
  startDate: Date;
  stopDate: Date | null;
  error: string | null;
  cause: string | null;
};

// Step Functions, bound to the job-runner state machine.
export interface WorkflowEngine {
  // Starts an execution named `name` (unique for 90 days) and returns its ARN.
  start(name: string, input: unknown): Promise<string>;
  // The ARN an execution started with `name` has (whether or not it exists).
  executionArnFor(name: string): string;
  stop(executionArn: string, cause: string): Promise<void>;
  // null if there is no such execution.
  describe(executionArn: string): Promise<WorkflowExecution | null>;
}

export type LogEvent = { timestamp: number; message: string; stream: string };

export type LogQuery = {
  logGroup: string;
  // Only these streams, when given.
  streams?: string[];
  // CloudWatch Logs filter pattern, when given.
  pattern?: string;
  startTime: number;
  endTime?: number;
  nextToken?: string;
  limit: number;
};

// CloudWatch Logs.
export interface LogStore {
  // Events in time order. A missing log group reads as empty.
  filter(query: LogQuery): Promise<{ events: LogEvent[]; nextToken: string | null }>;
}

// Secrets Manager. Values are only read by the notifier; config apply only checks existence.
export interface SecretStore {
  exists(name: string): Promise<boolean>;
  // The secret's string value (the notifier reads webhook URLs).
  get(name: string): Promise<string>;
}

// SQS: messages for the notifier (docs/design.md §2.7).
export interface EventQueue {
  send(messages: unknown[]): Promise<void>;
}

// S3: where old executions and pipeline runs are written before they are deleted (docs/design.md
// §2.8).
export interface ArchiveStore {
  // Writes `body` at `key`, replacing what is there.
  put(key: string, body: Uint8Array): Promise<void>;
}
