// In-memory implementations of the ports for unit tests.
import type {
  ArchiveStore,
  EventQueue,
  LogEvent,
  LogQuery,
  LogStore,
  ResourceInspector,
  ScheduleRegistry,
  ScheduleSpec,
  SecretStore,
  WorkflowEngine,
  WorkflowExecution,
} from "./index.ts";

export class MemoryScheduleRegistry implements ScheduleRegistry {
  readonly schedules = new Map<string, ScheduleSpec>();
  // Names whose next create / update / delete fails, to test partial failures.
  readonly failing = new Set<string>();

  async list() {
    return [...this.schedules.values()].map((s) => structuredClone(s));
  }

  async create(spec: ScheduleSpec) {
    this.check(spec.name);
    if (this.schedules.has(spec.name)) throw new Error(`schedule ${spec.name} already exists`);
    this.schedules.set(spec.name, structuredClone(spec));
  }

  async update(spec: ScheduleSpec) {
    this.check(spec.name);
    if (!this.schedules.has(spec.name)) throw new Error(`schedule ${spec.name} does not exist`);
    this.schedules.set(spec.name, structuredClone(spec));
  }

  async delete(name: string) {
    this.check(name);
    this.schedules.delete(name);
  }

  private check(name: string) {
    if (this.failing.has(name)) throw new Error(`injected failure for ${name}`);
  }
}

export class MemoryResourceInspector implements ResourceInspector {
  readonly resources = new Map<string, Record<string, string>>();
  // "<task definition ARN>#<container>" -> awslogs settings.
  readonly logConfigs = new Map<string, { logGroup: string; streamPrefix: string }>();
  // "<cluster ARN>#<group>" -> task ARNs.
  readonly tasks = new Map<string, string[]>();
  // Task definition ARN -> roles. Task definitions added without roles pass none.
  readonly taskRoles = new Map<
    string,
    { taskRoleArn: string | null; executionRoleArn: string | null }
  >();

  add(arn: string, tags: Record<string, string> = {}) {
    this.resources.set(arn, tags);
    return this;
  }

  async getTaskRoles(taskDefinitionArn: string) {
    if (!this.resources.has(taskDefinitionArn)) return null;
    return this.taskRoles.get(taskDefinitionArn) ?? { taskRoleArn: null, executionRoleArn: null };
  }

  async getTags(arn: string) {
    return this.resources.get(arn) ?? null;
  }

  async getContainerLogConfig(taskDefinitionArn: string, containerName: string) {
    return this.logConfigs.get(`${taskDefinitionArn}#${containerName}`) ?? null;
  }

  async listTasksInGroup(clusterArn: string, _taskDefinitionArn: string, group: string) {
    return this.tasks.get(`${clusterArn}#${group}`) ?? [];
  }
}

// Executions start as RUNNING and stay so until a test finishes them with `finish`.
export class MemoryWorkflowEngine implements WorkflowEngine {
  readonly executions = new Map<string, WorkflowExecution>();
  readonly stopped: { executionArn: string; cause: string }[] = [];
  // Makes the next start fail, to test error handling.
  failNextStart: Error | null = null;

  readonly stateMachineArn: string;

  constructor(
    stateMachineArn = "arn:aws:states:ap-northeast-1:123456789012:stateMachine:job-runner",
  ) {
    this.stateMachineArn = stateMachineArn;
  }

  executionArnFor(name: string) {
    return `${this.stateMachineArn.replace(":stateMachine:", ":execution:")}:${name}`;
  }

  async start(name: string, input: unknown) {
    if (this.failNextStart) {
      const e = this.failNextStart;
      this.failNextStart = null;
      throw e;
    }
    const executionArn = this.executionArnFor(name);
    if (this.executions.has(executionArn)) throw new Error(`execution ${name} already exists`);
    this.executions.set(executionArn, {
      executionArn,
      status: "RUNNING",
      input: JSON.stringify(input),
      startDate: new Date(),
      stopDate: null,
      error: null,
      cause: null,
    });
    return executionArn;
  }

  async stop(executionArn: string, cause: string) {
    const execution = this.executions.get(executionArn);
    if (!execution) throw new Error(`execution ${executionArn} does not exist`);
    this.stopped.push({ executionArn, cause });
    if (execution.status === "RUNNING") this.finish(executionArn, "ABORTED", { cause });
  }

  async describe(executionArn: string) {
    const execution = this.executions.get(executionArn);
    return execution ? structuredClone(execution) : null;
  }

  finish(
    executionArn: string,
    status: WorkflowExecution["status"],
    { error = null, cause = null }: { error?: string | null; cause?: string | null } = {},
  ) {
    const execution = this.executions.get(executionArn);
    if (!execution) throw new Error(`execution ${executionArn} does not exist`);
    Object.assign(execution, { status, error, cause, stopDate: new Date() });
    return structuredClone(execution);
  }
}

export class MemoryLogStore implements LogStore {
  readonly groups = new Map<string, LogEvent[]>();
  readonly queries: LogQuery[] = [];

  add(logGroup: string, ...events: LogEvent[]) {
    this.groups.set(logGroup, [...(this.groups.get(logGroup) ?? []), ...events]);
    return this;
  }

  // Pattern support is limited to `?"term" ?"term"` (any of the quoted terms), which is all the
  // log lookup uses. nextToken is the offset into the matching events.
  async filter(query: LogQuery) {
    this.queries.push(query);
    const terms = [...(query.pattern ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1] as string);
    const matching = (this.groups.get(query.logGroup) ?? [])
      .filter(
        (e) =>
          e.timestamp >= query.startTime &&
          (query.endTime === undefined || e.timestamp <= query.endTime) &&
          (!query.streams || query.streams.includes(e.stream)) &&
          (terms.length === 0 || terms.some((t) => e.message.includes(t))),
      )
      .sort((a, b) => a.timestamp - b.timestamp);
    const offset = Number(query.nextToken ?? 0);
    const events = matching.slice(offset, offset + query.limit);
    const next = offset + events.length;
    return { events, nextToken: next < matching.length ? String(next) : null };
  }
}

export class MemorySecretStore implements SecretStore {
  readonly values = new Map<string, string>();

  add(name: string, value = `https://hooks.example.com/${name}`) {
    this.values.set(name, value);
    return this;
  }

  async exists(name: string) {
    return this.values.has(name);
  }

  async get(name: string) {
    const value = this.values.get(name);
    if (value === undefined) throw new Error(`secret ${name} does not exist`);
    return value;
  }
}

export class MemoryEventQueue implements EventQueue {
  readonly sent: unknown[] = [];
  // Makes the next send fail, to test error handling.
  failNextSend: Error | null = null;

  async send(messages: unknown[]) {
    if (this.failNextSend) {
      const e = this.failNextSend;
      this.failNextSend = null;
      throw e;
    }
    this.sent.push(...structuredClone(messages));
  }
}

export class MemoryArchiveStore implements ArchiveStore {
  readonly objects = new Map<string, Uint8Array>();
  // Makes the next put fail, to test error handling.
  failNextPut: Error | null = null;

  async put(key: string, body: Uint8Array) {
    if (this.failNextPut) {
      const e = this.failNextPut;
      this.failNextPut = null;
      throw e;
    }
    this.objects.set(key, body.slice());
  }
}
