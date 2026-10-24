// Renders the console on a memory history with a fake ConsoleApi (vi.fn per method, answering from
// fixtures), so screen tests drive the real router and screens.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory } from "@tanstack/react-router";
import { render } from "@testing-library/react";
import { vi } from "vitest";
import { App } from "../../src/App.tsx";
import type { ConsoleApi, Execution, Job, Me, Pipeline, PipelineRun } from "../../src/data.ts";

export const operator: Me = {
  type: "user",
  id: "sub-1",
  username: "google_alice",
  roles: ["operator"],
  permissions: ["read", "execute"],
};
export const viewer: Me = {
  type: "user",
  id: "sub-2",
  username: "google_bob",
  roles: ["viewer"],
  permissions: ["read"],
};

export const job = (overrides: Partial<Job> = {}): Job => ({
  name: "extract",
  description: "Extracts things",
  ownerTeam: "platform",
  runner: "lambda",
  target: { functionArn: "arn:aws:lambda:ap-northeast-1:000000000000:function:extract" },
  input: { step: "extract" },
  timeoutSeconds: 300,
  retry: { maxAttempts: 2, intervalSeconds: 30, backoffRate: 2 },
  concurrency: { policy: "skip", max: 1 },
  notifications: [],
  manualRun: { overridable: ["input", "timeoutSeconds"] },
  logGroup: "/aws/lambda/extract",
  schedules: [
    {
      targetType: "job",
      target: "extract",
      name: "every-5-minutes",
      expression: "rate(5 minutes)",
      timezone: "UTC",
      enabled: true,
      input: {},
      startAt: null,
      endAt: null,
    },
  ],
  updatedAt: "2026-10-24T00:00:00.000Z",
  ...overrides,
});

export const execution = (overrides: Partial<Execution> = {}): Execution => ({
  id: "11111111-1111-4111-8111-111111111111",
  job: "extract",
  trigger: "manual",
  triggeredBy: "user:google_alice",
  schedule: null,
  pipelineRunId: null,
  nodeId: null,
  status: "SUCCEEDED",
  override: null,
  input: { step: "extract" },
  timeoutSeconds: 300,
  error: null,
  output: { ok: true },
  attempts: [
    {
      attempt: 1,
      status: "SUCCEEDED",
      startedAt: "2026-10-24T01:00:00.000Z",
      finishedAt: "2026-10-24T01:00:05.000Z",
      error: null,
      requestId: "r-1",
      taskArn: null,
    },
  ],
  scheduledAt: null,
  queuedAt: null,
  startedAt: "2026-10-24T01:00:00.000Z",
  finishedAt: "2026-10-24T01:00:05.000Z",
  createdAt: "2026-10-24T01:00:00.000Z",
  ...overrides,
});

const node = (id: string, dependsOn: string[] = [], job = id) => ({
  id,
  job,
  dependsOn,
  triggerRule: "all_success" as const,
  input: {},
});

export const pipeline = (overrides: Partial<Pipeline> = {}): Pipeline => ({
  name: "etl",
  description: "Two extracts fan in to load",
  ownerTeam: "platform",
  nodes: [
    node("extract-orders", [], "extract"),
    node("extract-customers", [], "extract"),
    node("load", ["extract-orders", "extract-customers"]),
  ],
  timeoutSeconds: 3600,
  concurrency: { policy: "allow", max: 1 },
  notifications: [],
  manualRun: { overridable: ["input"] },
  schedules: [],
  updatedAt: "2026-10-24T00:00:00.000Z",
  ...overrides,
});

export const pipelineRun = (overrides: Partial<PipelineRun> = {}): PipelineRun => ({
  id: "22222222-2222-4222-8222-222222222222",
  pipeline: "etl",
  trigger: "manual",
  triggeredBy: "user:google_alice",
  schedule: null,
  status: "RUNNING",
  retryOf: null,
  override: null,
  input: { day: "2026-10-23" },
  timeoutSeconds: 3600,
  error: null,
  scheduledAt: null,
  startedAt: "2026-10-24T01:00:00.000Z",
  finishedAt: null,
  createdAt: "2026-10-24T01:00:00.000Z",
  nodes: [
    {
      ...node("extract-orders", [], "extract"),
      status: "SUCCEEDED",
      executionId: "33333333-3333-4333-8333-333333333333",
      startedAt: "2026-10-24T01:00:00.000Z",
      finishedAt: "2026-10-24T01:00:05.000Z",
    },
    {
      ...node("extract-customers", [], "extract"),
      status: "RUNNING",
      executionId: "44444444-4444-4444-8444-444444444444",
      startedAt: "2026-10-24T01:00:00.000Z",
      finishedAt: null,
    },
    {
      ...node("load", ["extract-orders", "extract-customers"]),
      status: "PENDING",
      executionId: null,
      startedAt: null,
      finishedAt: null,
    },
  ],
  ...overrides,
});

export const fakeApi = (me: Me = operator) => {
  const api = {
    me: vi.fn<ConsoleApi["me"]>(async () => me),
    listJobs: vi.fn<ConsoleApi["listJobs"]>(async () => [job()]),
    getJob: vi.fn<ConsoleApi["getJob"]>(async (name: string) => job({ name })),
    listPipelines: vi.fn<ConsoleApi["listPipelines"]>(async () => [pipeline()]),
    getPipeline: vi.fn<ConsoleApi["getPipeline"]>(async (name: string) => pipeline({ name })),
    listExecutions: vi.fn<ConsoleApi["listExecutions"]>(async () => ({
      items: [execution()],
      nextCursor: null,
    })),
    getExecution: vi.fn<ConsoleApi["getExecution"]>(async (id: string) => execution({ id })),
    getLogs: vi.fn<ConsoleApi["getLogs"]>(async () => ({
      events: [],
      nextToken: null,
      running: false,
    })),
    listPipelineRuns: vi.fn<ConsoleApi["listPipelineRuns"]>(async () => ({
      items: [(({ nodes: _, ...summary }) => summary)(pipelineRun())],
      nextCursor: null,
    })),
    getPipelineRun: vi.fn<ConsoleApi["getPipelineRun"]>(async (id: string) => pipelineRun({ id })),
    runJob: vi.fn<ConsoleApi["runJob"]>(async () =>
      execution({ id: "55555555-5555-4555-8555-555555555555", status: "PENDING" }),
    ),
    runPipeline: vi.fn<ConsoleApi["runPipeline"]>(async () =>
      pipelineRun({ id: "66666666-6666-4666-8666-666666666666" }),
    ),
    stopExecution: vi.fn<ConsoleApi["stopExecution"]>(async (id: string) =>
      execution({ id, status: "ABORTED" }),
    ),
    listAuditLogs: vi.fn<ConsoleApi["listAuditLogs"]>(async () => ({
      items: [
        {
          id: "a1",
          at: "2026-10-24T01:00:00.000Z",
          actor: "user:google_alice",
          actorType: "user",
          action: "execution.start",
          resourceType: "execution",
          resourceId: "11111111-1111-4111-8111-111111111111",
          detail: { job: "extract" },
        },
      ],
      nextCursor: null,
    })),
    getConfigRevision: vi.fn<ConsoleApi["getConfigRevision"]>(async (id) => ({
      id,
      gitSha: "0123456789abcdef",
      appliedBy: "deploy",
      appliedAt: "2026-10-24T01:00:00.000Z",
      changes: [
        {
          kind: "job",
          name: "extract",
          action: "update",
          fields: [{ field: "timeoutSec", before: 300, after: 600 }],
        },
      ],
    })),
    retryPipelineRun: vi.fn<ConsoleApi["retryPipelineRun"]>(async (id) =>
      pipelineRun({ id: "99999999-9999-4999-8999-999999999999", retryOf: id }),
    ),
    stopPipelineRun: vi.fn<ConsoleApi["stopPipelineRun"]>(async (id: string) =>
      pipelineRun({ id, status: "ABORTED" }),
    ),
  };
  return api;
};

export type FakeApi = ReturnType<typeof fakeApi>;

// The search params of the current address, ignoring their order.
export const searchOf = (history: { location: { search: string } }) =>
  Object.fromEntries(new URLSearchParams(history.location.search));

export function renderConsole(path: string, api: ConsoleApi = fakeApi(), onLogout = vi.fn()) {
  const history = createMemoryHistory({ initialEntries: [path] });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const result = render(
    <QueryClientProvider client={client}>
      <App api={api} onLogout={onLogout} history={history} />
    </QueryClientProvider>,
  );
  return { ...result, history, api, onLogout };
}
