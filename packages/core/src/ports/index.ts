// Ports: what the domain logic needs from the cloud (docs/design.md §2.9). The AWS implementations
// are in ../adapters/aws (also used against MiniStack locally); in-memory ones for unit tests are in
// ./memory.ts.

export type ScheduleState = "ENABLED" | "DISABLED";

export type ScheduleSpec = {
  name: string;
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
}

// Secrets Manager. Values are only read by the notifier; config apply only checks existence.
export interface SecretStore {
  exists(name: string): Promise<boolean>;
}
