import { ExecutionStatus, ScheduleTargetType, Trigger } from "@job-jockey/proto";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../src/query.ts";
import {
  fakeApi,
  pipeline,
  pipelineRun,
  renderConsole,
  runSummary,
  searchOf,
  ts,
  viewer,
} from "./support/console.tsx";

const confirm = vi.fn(() => true);
window.confirm = confirm;

afterEach(() => {
  cleanup();
  confirm.mockReset().mockReturnValue(true);
});

describe("pipelines", () => {
  it("lists the pipelines", async () => {
    const api = fakeApi();
    api.listPipelines.mockResolvedValue([
      pipeline(),
      pipeline({
        name: "nightly",
        description: undefined,
        schedules: [
          {
            targetType: ScheduleTargetType.PIPELINE,
            target: "nightly",
            name: "nightly",
            expression: "cron(0 2 * * ? *)",
            timezone: "Asia/Tokyo",
            enabled: true,
            input: {},
            startAt: undefined,
            endAt: undefined,
          },
          {
            targetType: ScheduleTargetType.PIPELINE,
            target: "nightly",
            name: "paused",
            expression: "cron(0 4 * * ? *)",
            timezone: "Asia/Tokyo",
            enabled: false,
            input: {},
            startAt: undefined,
            endAt: undefined,
          },
        ],
      }),
    ]);
    const { history } = renderConsole("/pipelines", api);
    expect((await screen.findByText("cron(0 2 * * ? *)")).closest("del")).toBeNull();
    expect(screen.getByText("cron(0 4 * * ? *)").closest("del")).not.toBeNull();
    fireEvent.click(screen.getByRole("link", { name: "etl" }));
    await waitFor(() => expect(history.location.pathname).toBe("/pipelines/etl"));
  });

  it("shows the runs running and pending, linked to them", async () => {
    const api = fakeApi();
    api.listPipelines.mockResolvedValue([
      pipeline({ runningCount: 1 }),
      pipeline({ name: "nightly", pendingCount: 3 }),
    ]);
    const { history } = renderConsole("/pipelines", api);
    expect(await screen.findByRole("link", { name: "1 running" })).toBeDefined();
    fireEvent.click(screen.getByRole("link", { name: "3 pending" }));
    await waitFor(() => expect(history.location.pathname).toBe("/pipeline-runs"));
    expect(searchOf(history)).toEqual({ pipeline: "nightly", status: "PENDING" });
  });

  it("says how pipelines are added when there are none", async () => {
    const api = fakeApi();
    api.listPipelines.mockResolvedValue([]);
    renderConsole("/pipelines", api);
    expect(await screen.findByText(/No pipelines/)).toBeDefined();
  });

  it("shows the graph, nodes, schedules and recent runs of a pipeline", async () => {
    const { api } = renderConsole("/pipelines/etl");
    expect(await screen.findByRole("img", { name: "pipeline graph" })).toBeDefined();
    // Definitions have no executions, so the nodes do not link anywhere.
    expect(screen.getByLabelText("load").getAttribute("role")).toBeNull();
    const nodes = screen.getAllByRole("table")[0] as HTMLElement;
    expect(within(nodes).getByText("extract-orders, extract-customers")).toBeDefined();
    expect(within(nodes).getByText("all_success")).toBeDefined();
    expect(screen.getByText("3600s for the whole run")).toBeDefined();
    expect(await screen.findByRole("link", { name: "22222222" })).toBeDefined();
    expect(api.listPipelineRuns).toHaveBeenCalledWith({ pipeline: "etl", limit: 20 });
  });

  it("activates a schedule of the pipeline, and stops it", async () => {
    const api = fakeApi();
    const schedule = {
      targetType: ScheduleTargetType.PIPELINE,
      target: "etl",
      name: "every-minute",
      expression: "rate(1 minute)",
      timezone: "UTC",
      enabled: false,
      input: {},
      activationMaxMinutes: 10,
    };
    api.getPipeline.mockResolvedValueOnce(pipeline({ schedules: [schedule] })).mockResolvedValue(
      pipeline({
        schedules: [{ ...schedule, activeUntil: ts(new Date(Date.now() + 60_000).toISOString()) }],
      }),
    );
    renderConsole("/pipelines/etl", api);
    fireEvent.click(await screen.findByRole("button", { name: "Activate" }));
    await waitFor(() =>
      expect(api.activateSchedule).toHaveBeenCalledWith(
        { kind: "pipeline", name: "etl" },
        "every-minute",
        10,
      ),
    );
    fireEvent.click(await screen.findByRole("button", { name: "Stop" }));
    await waitFor(() =>
      expect(api.stopScheduleActivation).toHaveBeenCalledWith(
        { kind: "pipeline", name: "etl" },
        "every-minute",
      ),
    );
  });

  it("charts the duration of the recent runs, each opening the run", async () => {
    const { history } = renderConsole("/pipelines/etl");
    const chart = await screen.findByRole("group", { name: "Duration of recent runs" });
    const [mark] = within(chart).getAllByRole("button");
    fireEvent.click(mark as Element);
    await waitFor(() => expect(history.location.pathname).toMatch(/^\/pipeline-runs\/[0-9a-f-]+$/));
  });

  it("runs the pipeline and opens the run", async () => {
    const { api, history } = renderConsole("/pipelines/etl");
    const form = (await screen.findByRole("button", { name: "Run now" })).closest(
      "form",
    ) as HTMLFormElement;
    // Only input may be overridden for this pipeline.
    expect(within(form).queryByLabelText(/Timeout/)).toBeNull();
    fireEvent.change(within(form).getByLabelText(/Input/), { target: { value: '{"a": 1}' } });
    fireEvent.submit(form);
    await waitFor(() =>
      expect(history.location.pathname).toBe("/pipeline-runs/66666666-6666-4666-8666-666666666666"),
    );
    expect(api.runPipeline).toHaveBeenCalledWith("etl", { input: { a: 1 } }, expect.any(String));
  });

  it("shows the pipeline's config file on request", async () => {
    renderConsole("/pipelines/etl");
    fireEvent.click(await screen.findByRole("button", { name: "Show config file" }));
    expect(screen.getByLabelText("config/pipelines/etl.yaml").textContent).toContain(
      "kind: Pipeline\n",
    );
  });

  it("shows pipelines without overrides or description", async () => {
    const api = fakeApi(viewer);
    api.getPipeline.mockResolvedValue(
      pipeline({ description: undefined, manualRun: { overridable: [] } }),
    );
    renderConsole("/pipelines/etl", api);
    expect(await screen.findByText(/Running needs the operator role/)).toBeDefined();
  });
});

describe("pipeline runs", () => {
  it("lists runs, filtered by pipeline and status, with paging in the address", async () => {
    const api = fakeApi();
    api.listPipelineRuns.mockResolvedValue({
      items: [runSummary({ trigger: Trigger.SCHEDULED, schedule: "nightly" })],
      nextCursor: "22222222-2222-4222-8222-222222222222",
    });
    const { history } = renderConsole("/pipeline-runs", api);
    expect(await screen.findByText("schedule nightly")).toBeDefined();
    await screen.findByRole("option", { name: "etl" });
    fireEvent.change(screen.getByLabelText("Pipeline"), { target: { value: "etl" } });
    await waitFor(() => expect(searchOf(history)).toEqual({ pipeline: "etl" }));
    fireEvent.change(screen.getByLabelText("Status"), { target: { value: "FAILED" } });
    await waitFor(() => expect(searchOf(history)).toEqual({ pipeline: "etl", status: "FAILED" }));
    fireEvent.click(await screen.findByRole("button", { name: "Older" }));
    await waitFor(() =>
      expect(api.listPipelineRuns).toHaveBeenLastCalledWith({
        pipeline: "etl",
        status: "FAILED",
        cursor: "22222222-2222-4222-8222-222222222222",
      }),
    );
    fireEvent.click(await screen.findByRole("button", { name: "Newest" }));
    await waitFor(() => expect(searchOf(history)).toEqual({ pipeline: "etl", status: "FAILED" }));
  });

  it("are fetched again on Refresh", async () => {
    const { api } = renderConsole("/pipeline-runs");
    await screen.findByText("manual (user:google_alice)");
    expect(api.listPipelineRuns).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(api.listPipelineRuns).toHaveBeenCalledTimes(2));
  });

  it("ignores unknown filter values in the address", async () => {
    const { api } = renderConsole("/pipeline-runs?status=DONE&pipeline=");
    await screen.findByText("manual (user:google_alice)");
    expect(api.listPipelineRuns).toHaveBeenCalledWith({});
  });

  it("draws the run with node statuses, opening a node's execution", async () => {
    const { history } = renderConsole("/pipeline-runs/22222222-2222-4222-8222-222222222222");
    const node = await screen.findByRole("link", { name: "extract-customers: RUNNING" });
    expect(screen.getByLabelText("load: PENDING").getAttribute("role")).toBeNull();
    expect(screen.getByLabelText("input").textContent).toContain('"day": "2026-10-23"');
    fireEvent.keyDown(node, { key: "Enter" });
    await waitFor(() =>
      expect(history.location.pathname).toBe("/executions/44444444-4444-4444-8444-444444444444"),
    );
  });

  it("opens a node's execution from the graph by click or space, and from the table", async () => {
    const { history } = renderConsole("/pipeline-runs/22222222-2222-4222-8222-222222222222");
    const node = await screen.findByRole("link", { name: "extract-orders: SUCCEEDED" });
    fireEvent.keyDown(node, { key: "a" });
    expect(history.location.pathname).toBe("/pipeline-runs/22222222-2222-4222-8222-222222222222");
    fireEvent.keyDown(node, { key: " " });
    await waitFor(() =>
      expect(history.location.pathname).toBe("/executions/33333333-3333-4333-8333-333333333333"),
    );
    history.back();
    fireEvent.click(await screen.findByRole("link", { name: "extract-orders: SUCCEEDED" }));
    await waitFor(() =>
      expect(history.location.pathname).toBe("/executions/33333333-3333-4333-8333-333333333333"),
    );
  });

  it("stops a running run after confirming", async () => {
    confirm.mockReturnValueOnce(false);
    const { api } = renderConsole("/pipeline-runs/22222222-2222-4222-8222-222222222222");
    const stop = await screen.findByRole("button", { name: "Stop" });
    fireEvent.click(stop);
    // Mutations call the API asynchronously; give a stray call the chance to happen.
    await act(() => new Promise((r) => setTimeout(r, 20)));
    expect(api.stopPipelineRun).not.toHaveBeenCalled();
    fireEvent.click(stop);
    expect(await screen.findByText("ABORTED")).toBeDefined();
    expect(api.stopPipelineRun).toHaveBeenCalledWith("22222222-2222-4222-8222-222222222222");
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
  });

  it("shows why a stop failed", async () => {
    const api = fakeApi();
    api.stopPipelineRun.mockRejectedValue(new ApiError(409, "already finished"));
    renderConsole("/pipeline-runs/22222222-2222-4222-8222-222222222222", api);
    fireEvent.click(await screen.findByRole("button", { name: "Stop" }));
    expect((await screen.findByRole("alert")).textContent).toBe("already finished");
  });

  it("does not offer stopping a running run to viewers", async () => {
    renderConsole("/pipeline-runs/22222222-2222-4222-8222-222222222222", fakeApi(viewer));
    expect(await screen.findByRole("link", { name: "extract-customers: RUNNING" })).toBeDefined();
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
  });

  it("shows how a finished run ended, without a stop button for viewers", async () => {
    const api = fakeApi(viewer);
    api.getPipelineRun.mockResolvedValue(
      pipelineRun({
        status: ExecutionStatus.FAILED,
        finishedAt: ts("2026-10-24T01:10:00.000Z"),
        error: { error: "Pipeline.NodeFailed", cause: "failed nodes: load" },
      }),
    );
    renderConsole("/pipeline-runs/22222222-2222-4222-8222-222222222222", api);
    expect(await screen.findByText("Pipeline.NodeFailed")).toBeDefined();
    expect(screen.getByText("failed nodes: load")).toBeDefined();
    expect(screen.getByText("10m")).toBeDefined();
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
  });

  it("retries a failed run and opens the new run, which links back", async () => {
    const api = fakeApi();
    api.getPipelineRun.mockImplementation(async (id) =>
      id === "22222222-2222-4222-8222-222222222222"
        ? pipelineRun({ id, status: ExecutionStatus.FAILED })
        : pipelineRun({ id, retryOf: "22222222-2222-4222-8222-222222222222" }),
    );
    const { history } = renderConsole("/pipeline-runs/22222222-2222-4222-8222-222222222222", api);
    fireEvent.click(await screen.findByRole("button", { name: "Retry failed nodes" }));
    await waitFor(() =>
      expect(history.location.pathname).toBe("/pipeline-runs/99999999-9999-4999-8999-999999999999"),
    );
    expect(api.retryPipelineRun).toHaveBeenCalledWith(
      "22222222-2222-4222-8222-222222222222",
      expect.stringMatching(/^[0-9a-f-]{36}$/),
    );
    expect(await screen.findByText(/nodes that succeeded there were not run again/)).toBeDefined();
    expect(screen.getByRole("link", { name: "22222222" })).toBeDefined();
    // Running runs cannot be retried.
    expect(screen.queryByRole("button", { name: "Retry failed nodes" })).toBeNull();
  });

  it("says when a pipeline run was archived", async () => {
    const api = fakeApi();
    api.getPipelineRun.mockRejectedValue(new ApiError(410, "GET pipeline run failed: 410"));
    renderConsole("/pipeline-runs/22222222-2222-4222-8222-222222222222", api);
    expect(await screen.findByRole("heading", { name: "Archived" })).toBeDefined();
  });

  it("shows why a retry failed, and offers no retry to viewers", async () => {
    const api = fakeApi();
    api.getPipelineRun.mockResolvedValue(pipelineRun({ status: ExecutionStatus.TIMED_OUT }));
    api.retryPipelineRun.mockRejectedValue(new ApiError(409, 'pipeline "etl" has been deleted'));
    renderConsole("/pipeline-runs/22222222-2222-4222-8222-222222222222", api);
    fireEvent.click(await screen.findByRole("button", { name: "Retry failed nodes" }));
    expect((await screen.findByRole("alert")).textContent).toBe('pipeline "etl" has been deleted');
    cleanup();
    const viewerApi = fakeApi(viewer);
    viewerApi.getPipelineRun.mockResolvedValue(pipelineRun({ status: ExecutionStatus.ABORTED }));
    renderConsole("/pipeline-runs/22222222-2222-4222-8222-222222222222", viewerApi);
    expect(await screen.findByText("ABORTED")).toBeDefined();
    expect(screen.queryByRole("button", { name: "Retry failed nodes" })).toBeNull();
  });
});
