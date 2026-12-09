// Renders the console on a memory history with a fake ConsoleApi (vi.fn per method, answering from
// fixtures), so screen tests drive the real router and screens.
import { create, type DescMessage, fromJson, type MessageInitShape } from "@bufbuild/protobuf";
import { timestampFromDate, ValueSchema } from "@bufbuild/protobuf/wkt";
import {
  ActorType,
  AuditLogSchema,
  ConcurrencyPolicy,
  ConfigRevision_Action,
  ConfigRevision_Kind,
  ConfigRevisionSchema,
  ExecutionSchema,
  ExecutionStatus,
  JobSchema,
  MeSchema,
  NodeStatus,
  OverridableField,
  Permission,
  PipelineRunSchema,
  PipelineSchema,
  Role,
  ScheduleSchema,
  ScheduleTargetType,
  Trigger,
  TriggerRule,
} from "@job-jockey/proto";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory } from "@tanstack/react-router";
import { render } from "@testing-library/react";
import { vi } from "vitest";
import { App } from "../../src/App.tsx";
import type {
  AuditLog,
  ConfigRevision,
  ConsoleApi,
  Execution,
  Job,
  Me,
  Pipeline,
  PipelineRun,
} from "../../src/data.ts";

// A Timestamp from an ISO string, for fixtures.
export const ts = (iso: string) => timestampFromDate(new Date(iso));

type Init<Desc extends DescMessage> = MessageInitShape<Desc>;
// A message from its defaults with some fields replaced.
const make = <Desc extends DescMessage>(
  schema: Desc,
  defaults: Init<Desc>,
  overrides: Init<Desc>,
) => create(schema, { ...defaults, ...overrides } as Init<Desc>);

export const operator: Me = create(MeSchema, {
  principal: {
    case: "user",
    value: {
      id: "sub-1",
      username: "google_alice",
      roles: [Role.OPERATOR],
      permissions: [Permission.READ, Permission.EXECUTE],
    },
  },
});
export const viewer: Me = create(MeSchema, {
  principal: {
    case: "user",
    value: {
      id: "sub-2",
      username: "google_bob",
      roles: [Role.VIEWER],
      permissions: [Permission.READ],
    },
  },
});

export const job = (overrides: Init<typeof JobSchema> = {}): Job =>
  make(
    JobSchema,
    {
      name: "extract",
      description: "Extracts things",
      ownerTeam: "platform",
      target: {
        case: "lambda",
        value: { functionArn: "arn:aws:lambda:ap-northeast-1:000000000000:function:extract" },
      },
      input: { step: "extract" },
      timeoutSeconds: 300,
      retry: { maxAttempts: 2, intervalSeconds: 30, backoffRate: 2 },
      concurrency: { policy: ConcurrencyPolicy.SKIP, max: 1 },
      notifications: [],
      manualRun: { overridable: [OverridableField.INPUT, OverridableField.TIMEOUT_SECONDS] },
      logGroup: "/aws/lambda/extract",
      schedules: [
        {
          targetType: ScheduleTargetType.JOB,
          target: "extract",
          name: "every-5-minutes",
          description: "Keeps the extract fresh",
          expression: "rate(5 minutes)",
          timezone: "UTC",
          enabled: true,
          input: {},
        },
      ],
      updatedAt: ts("2026-10-24T00:00:00.000Z"),
    },
    overrides,
  );

export const execution = (overrides: Init<typeof ExecutionSchema> = {}): Execution =>
  make(
    ExecutionSchema,
    {
      id: "11111111-1111-4111-8111-111111111111",
      job: "extract",
      trigger: Trigger.MANUAL,
      triggeredBy: "user:google_alice",
      status: ExecutionStatus.SUCCEEDED,
      input: { step: "extract" },
      timeoutSeconds: 300,
      output: fromJson(ValueSchema, { ok: true }),
      attempts: [
        {
          attempt: 1,
          status: ExecutionStatus.SUCCEEDED,
          startedAt: ts("2026-10-24T01:00:00.000Z"),
          finishedAt: ts("2026-10-24T01:00:05.000Z"),
          requestId: "r-1",
        },
      ],
      startedAt: ts("2026-10-24T01:00:00.000Z"),
      finishedAt: ts("2026-10-24T01:00:05.000Z"),
      createdAt: ts("2026-10-24T01:00:00.000Z"),
    },
    overrides,
  );

const node = (id: string, dependsOn: string[] = [], job = id) => ({
  id,
  job,
  dependsOn,
  triggerRule: TriggerRule.ALL_SUCCESS,
  input: {},
});

export const pipeline = (overrides: Init<typeof PipelineSchema> = {}): Pipeline =>
  make(
    PipelineSchema,
    {
      name: "etl",
      description: "Two extracts fan in to load",
      ownerTeam: "platform",
      nodes: [
        node("extract-orders", [], "extract"),
        node("extract-customers", [], "extract"),
        node("load", ["extract-orders", "extract-customers"]),
      ],
      timeoutSeconds: 3600,
      concurrency: { policy: ConcurrencyPolicy.ALLOW, max: 1 },
      notifications: [],
      manualRun: { overridable: [OverridableField.INPUT] },
      schedules: [],
      updatedAt: ts("2026-10-24T00:00:00.000Z"),
    },
    overrides,
  );

export const pipelineRun = (overrides: Init<typeof PipelineRunSchema> = {}): PipelineRun =>
  make(
    PipelineRunSchema,
    {
      id: "22222222-2222-4222-8222-222222222222",
      pipeline: "etl",
      trigger: Trigger.MANUAL,
      triggeredBy: "user:google_alice",
      status: ExecutionStatus.RUNNING,
      input: { day: "2026-10-23" },
      timeoutSeconds: 3600,
      startedAt: ts("2026-10-24T01:00:00.000Z"),
      createdAt: ts("2026-10-24T01:00:00.000Z"),
      nodes: [
        {
          node: node("extract-orders", [], "extract"),
          status: NodeStatus.SUCCEEDED,
          executionId: "33333333-3333-4333-8333-333333333333",
          startedAt: ts("2026-10-24T01:00:00.000Z"),
          finishedAt: ts("2026-10-24T01:00:05.000Z"),
        },
        {
          node: node("extract-customers", [], "extract"),
          status: NodeStatus.RUNNING,
          executionId: "44444444-4444-4444-8444-444444444444",
          startedAt: ts("2026-10-24T01:00:00.000Z"),
        },
        {
          node: node("load", ["extract-orders", "extract-customers"]),
          status: NodeStatus.PENDING,
        },
      ],
    },
    overrides,
  );

// A run as lists return it, without its nodes.
export const runSummary = (overrides: Init<typeof PipelineRunSchema> = {}): PipelineRun =>
  pipelineRun({ ...overrides, nodes: [] });

export const auditLog = (overrides: Init<typeof AuditLogSchema> = {}): AuditLog =>
  make(
    AuditLogSchema,
    {
      id: "a1",
      at: ts("2026-10-24T01:00:00.000Z"),
      actor: "user:google_alice",
      actorType: ActorType.USER,
      action: "execution.start",
      resourceType: "execution",
      resourceId: "11111111-1111-4111-8111-111111111111",
      detail: fromJson(ValueSchema, { job: "extract" }),
    },
    overrides,
  );

export const configRevision = (overrides: Init<typeof ConfigRevisionSchema> = {}): ConfigRevision =>
  make(
    ConfigRevisionSchema,
    {
      id: "c1",
      gitSha: "0123456789abcdef",
      appliedBy: "deploy",
      appliedAt: ts("2026-10-24T01:00:00.000Z"),
      changes: [
        {
          kind: ConfigRevision_Kind.JOB,
          name: "extract",
          action: ConfigRevision_Action.UPDATE,
          fields: [
            {
              field: "timeoutSec",
              before: fromJson(ValueSchema, 300),
              after: fromJson(ValueSchema, 600),
            },
          ],
        },
      ],
    },
    overrides,
  );

export const fakeApi = (me: Me = operator) => {
  const api = {
    me: vi.fn<ConsoleApi["me"]>(async () => me),
    listJobs: vi.fn<ConsoleApi["listJobs"]>(async () => [job()]),
    getJob: vi.fn<ConsoleApi["getJob"]>(async (name: string) => job({ name })),
    listPipelines: vi.fn<ConsoleApi["listPipelines"]>(async () => [pipeline()]),
    getPipeline: vi.fn<ConsoleApi["getPipeline"]>(async (name: string) => pipeline({ name })),
    listExecutions: vi.fn<ConsoleApi["listExecutions"]>(async () => ({ items: [execution()] })),
    getExecution: vi.fn<ConsoleApi["getExecution"]>(async (id: string) => execution({ id })),
    getLogs: vi.fn<ConsoleApi["getLogs"]>(async () => ({ events: [], running: false })),
    listPipelineRuns: vi.fn<ConsoleApi["listPipelineRuns"]>(async () => ({
      items: [runSummary()],
    })),
    getPipelineRun: vi.fn<ConsoleApi["getPipelineRun"]>(async (id: string) => pipelineRun({ id })),
    runJob: vi.fn<ConsoleApi["runJob"]>(async () =>
      execution({ id: "55555555-5555-4555-8555-555555555555", status: ExecutionStatus.PENDING }),
    ),
    runPipeline: vi.fn<ConsoleApi["runPipeline"]>(async () =>
      pipelineRun({ id: "66666666-6666-4666-8666-666666666666" }),
    ),
    stopExecution: vi.fn<ConsoleApi["stopExecution"]>(async (id: string) =>
      execution({ id, status: ExecutionStatus.ABORTED }),
    ),
    listAuditLogs: vi.fn<ConsoleApi["listAuditLogs"]>(async () => ({ items: [auditLog()] })),
    getConfigRevision: vi.fn<ConsoleApi["getConfigRevision"]>(async (id) => configRevision({ id })),
    retryPipelineRun: vi.fn<ConsoleApi["retryPipelineRun"]>(async (id) =>
      pipelineRun({ id: "99999999-9999-4999-8999-999999999999", retryOf: id }),
    ),
    stopPipelineRun: vi.fn<ConsoleApi["stopPipelineRun"]>(async (id: string) =>
      pipelineRun({ id, status: ExecutionStatus.ABORTED }),
    ),
    activateSchedule: vi.fn<ConsoleApi["activateSchedule"]>(async (owner, name, minutes) =>
      create(ScheduleSchema, {
        target: owner.name,
        name,
        activeUntil: timestampFromDate(new Date(Date.now() + minutes * 60_000)),
      }),
    ),
    stopScheduleActivation: vi.fn<ConsoleApi["stopScheduleActivation"]>(async (owner, name) =>
      create(ScheduleSchema, { target: owner.name, name }),
    ),
  };
  return api;
};

export type FakeApi = ReturnType<typeof fakeApi>;

// The search params of the current address, ignoring their order.
export const searchOf = (history: { location: { search: string } }) =>
  Object.fromEntries(new URLSearchParams(history.location.search));

export function renderConsole(
  path: string,
  api: ConsoleApi = fakeApi(),
  onLogout = vi.fn(),
  traceUrl?: (traceId: string) => string | null,
) {
  const history = createMemoryHistory({ initialEntries: [path] });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const result = render(
    <QueryClientProvider client={client}>
      <App api={api} onLogout={onLogout} traceUrl={traceUrl} history={history} />
    </QueryClientProvider>,
  );
  return { ...result, history, api, onLogout };
}
