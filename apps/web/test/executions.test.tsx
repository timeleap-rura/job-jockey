import { ExecutionStatus, Trigger } from "@job-jockey/proto";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { formatLogTime } from "../src/format.ts";
import { FOLLOW_INTERVAL_MS, MAX_EVENTS } from "../src/LogViewer.tsx";
import { ApiError } from "../src/query.ts";
import {
  execution,
  fakeApi,
  job,
  renderConsole,
  searchOf,
  ts,
  viewer,
} from "./support/console.tsx";

const confirm = vi.fn(() => true);
window.confirm = confirm;

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  confirm.mockReset().mockReturnValue(true);
});

const ID = "11111111-1111-4111-8111-111111111111";

describe("execution history", () => {
  it("filters by job and status, and pages, keeping both in the address", async () => {
    const api = fakeApi();
    api.listJobs.mockResolvedValue([job(), job({ name: "load" })]);
    api.listExecutions.mockResolvedValue({
      items: [
        execution(),
        execution({
          id: "77777777-7777-4777-8777-777777777777",
          trigger: Trigger.SCHEDULED,
          schedule: "hourly",
          status: ExecutionStatus.RUNNING,
          finishedAt: undefined,
        }),
        execution({
          id: "88888888-8888-4888-8888-888888888888",
          trigger: Trigger.PIPELINE,
          nodeId: "load",
          startedAt: undefined,
        }),
      ],
      nextCursor: "88888888-8888-4888-8888-888888888888",
    });
    const { history } = renderConsole("/executions?job=extract", api);
    expect(await screen.findByText("schedule hourly")).toBeDefined();
    expect(screen.getByText("pipeline node load")).toBeDefined();
    expect(api.listExecutions).toHaveBeenCalledWith({ job: "extract" });

    await screen.findByRole("option", { name: "load" });
    fireEvent.change(screen.getByLabelText("Job"), { target: { value: "load" } });
    await waitFor(() => expect(searchOf(history)).toEqual({ job: "load" }));
    fireEvent.change(screen.getByLabelText("Status"), { target: { value: "RUNNING" } });
    await waitFor(() => expect(searchOf(history)).toEqual({ job: "load", status: "RUNNING" }));
    fireEvent.click(await screen.findByRole("button", { name: "Older" }));
    await waitFor(() =>
      expect(searchOf(history)).toEqual({
        job: "load",
        status: "RUNNING",
        cursor: "88888888-8888-4888-8888-888888888888",
      }),
    );
    // Changing a filter starts from the newest page again.
    fireEvent.change(screen.getByLabelText("Job"), { target: { value: "" } });
    await waitFor(() => expect(searchOf(history)).toEqual({ status: "RUNNING" }));
    fireEvent.change(screen.getByLabelText("Status"), { target: { value: "" } });
    await waitFor(() => expect(searchOf(history)).toEqual({}));
  });

  it("says when there is nothing to show", async () => {
    const api = fakeApi();
    api.listExecutions.mockResolvedValue({ items: [] });
    renderConsole("/executions", api);
    expect(await screen.findByText("No executions.")).toBeDefined();
    expect(screen.queryByRole("button", { name: "Older" })).toBeNull();
  });

  it("is not polled when nothing on it runs, and is fetched again on Refresh", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const api = fakeApi();
    api.listExecutions.mockResolvedValue({ items: [execution()] });
    renderConsole("/executions", api);
    const refresh = await screen.findByRole("button", { name: "Refresh" });
    await waitFor(() => expect(api.listExecutions).toHaveBeenCalledOnce());
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(api.listExecutions).toHaveBeenCalledOnce();
    fireEvent.click(refresh);
    await waitFor(() => expect(api.listExecutions).toHaveBeenCalledTimes(2));
  });

  it("counts a running execution's duration up, and shows the recorded one once it finishes", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date("2026-10-24T01:00:10.000Z"));
    const api = fakeApi();
    api.listExecutions
      .mockResolvedValueOnce({
        items: [execution({ status: ExecutionStatus.RUNNING, finishedAt: undefined })],
      })
      .mockResolvedValue({
        items: [execution({ finishedAt: ts("2026-10-24T01:00:11.000Z") })],
      });
    renderConsole("/executions", api);
    expect(await screen.findByText("10s")).toBeDefined();
    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(screen.getByText("12s")).toBeDefined();
    // Read again while it runs; the finished record carries its duration, which stays.
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(await screen.findByText("11s")).toBeDefined();
    const calls = api.listExecutions.mock.calls.length;
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(screen.getByText("11s")).toBeDefined();
    expect(api.listExecutions).toHaveBeenCalledTimes(calls);
  });
});

describe("an execution", () => {
  it("links to its trace when a tracing backend is configured", async () => {
    const api = fakeApi();
    api.getExecution.mockResolvedValue(execution({ traceId: "ab".repeat(16) }));
    renderConsole(`/executions/${ID}`, api, vi.fn(), (id) => `http://jaeger/trace/${id}`);
    const link = await screen.findByRole("link", { name: "ab".repeat(16) });
    expect(link.getAttribute("href")).toBe(`http://jaeger/trace/${"ab".repeat(16)}`);
    cleanup();

    // None without a backend.
    renderConsole(`/executions/${ID}`, api);
    await screen.findByText("Summary");
    expect(screen.queryByText("Trace")).toBeNull();
  });

  it("shows its summary, attempts, input, override and output", async () => {
    const api = fakeApi();
    api.getExecution.mockResolvedValue(
      execution({
        status: ExecutionStatus.FAILED,
        override: { input: { day: "x" } },
        error: { error: "Runtime.HandlerError", cause: "boom" },
        attempts: [
          {
            attempt: 1,
            status: ExecutionStatus.FAILED,
            startedAt: ts("2026-10-24T01:00:00.000Z"),
            finishedAt: ts("2026-10-24T01:00:02.000Z"),
            error: { error: "Runtime.HandlerError", cause: "boom" },
          },
        ],
        pipelineRunId: "22222222-2222-4222-8222-222222222222",
        nodeId: "load",
        trigger: Trigger.PIPELINE,
      }),
    );
    renderConsole(`/executions/${ID}`, api);
    const note = await screen.findByRole("note", { name: "error" });
    expect(note.textContent).toBe("Runtime.HandlerErrorboom");
    const attempts = screen.getAllByRole("table")[0] as HTMLElement;
    expect(within(attempts).getByText("2s")).toBeDefined();
    expect(screen.getByLabelText("override").textContent).toContain('"day": "x"');
    expect(screen.getByLabelText("output").textContent).toContain('"ok": true');
    expect(screen.getByRole("link", { name: "22222222 (node load)" })).toBeDefined();
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
  });

  it("refreshes while running, and stops after confirming", async () => {
    const api = fakeApi();
    api.getExecution.mockResolvedValue(
      execution({
        status: ExecutionStatus.RUNNING,
        attempts: [],
        finishedAt: undefined,
        timeoutSeconds: undefined,
      }),
    );
    renderConsole(`/executions/${ID}`, api);
    expect(await screen.findByText("No attempt has finished yet.")).toBeDefined();
    confirm.mockReturnValueOnce(false);
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    // Mutations call the API asynchronously; give a stray call the chance to happen.
    await act(() => new Promise((r) => setTimeout(r, 20)));
    expect(confirm).toHaveBeenCalledOnce();
    expect(api.stopExecution).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    expect(await screen.findByText("ABORTED")).toBeDefined();
    expect(api.stopExecution).toHaveBeenCalledWith(ID);
  });

  it("says when an execution was archived, and shows other errors as they are", async () => {
    const api = fakeApi();
    api.getExecution.mockRejectedValue(new ApiError(410, "GET execution failed: 410 (archived)"));
    renderConsole(`/executions/${ID}`, api);
    expect(await screen.findByRole("heading", { name: "Archived" })).toBeDefined();
    expect(screen.queryByRole("alert")).toBeNull();
    cleanup();
    const missing = fakeApi();
    missing.getExecution.mockRejectedValue(new ApiError(404, "GET execution failed: 404"));
    renderConsole(`/executions/${ID}`, missing);
    expect((await screen.findByRole("alert")).textContent).toBe("GET execution failed: 404");
  });

  it("shows why a stop failed", async () => {
    const api = fakeApi();
    api.getExecution.mockResolvedValue(execution({ status: ExecutionStatus.PENDING }));
    api.stopExecution.mockRejectedValue(new ApiError(409, "execution is already SUCCEEDED"));
    renderConsole(`/executions/${ID}`, api);
    fireEvent.click(await screen.findByRole("button", { name: "Stop" }));
    expect((await screen.findByRole("alert")).textContent).toBe("execution is already SUCCEEDED");
  });

  it("says since when a queued execution waits, and when a started one was queued", async () => {
    const api = fakeApi();
    api.getExecution.mockResolvedValueOnce(
      execution({
        status: ExecutionStatus.PENDING,
        queuedAt: ts("2026-10-24T00:59:00.000Z"),
        startedAt: undefined,
      }),
    );
    renderConsole(`/executions/${ID}`, api);
    expect(await screen.findByText("Waiting for a slot since")).toBeDefined();
    cleanup();
    api.getExecution.mockResolvedValueOnce(execution({ queuedAt: ts("2026-10-24T00:59:00.000Z") }));
    renderConsole(`/executions/${ID}`, api);
    expect(await screen.findByText("Queued at")).toBeDefined();
  });

  it("does not offer stopping to viewers", async () => {
    const api = fakeApi(viewer);
    api.getExecution.mockResolvedValue(execution({ status: ExecutionStatus.RUNNING }));
    renderConsole(`/executions/${ID}`, api);
    await screen.findByText("RUNNING");
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
  });
});

describe("re-running an execution", () => {
  const NEW_ID = "55555555-5555-4555-8555-555555555555";

  it("runs the job again with the same input and timeout after confirming, and opens the new run", async () => {
    const api = fakeApi();
    api.getExecution.mockImplementation(async (id) =>
      id === ID
        ? execution({ status: ExecutionStatus.FAILED, input: { day: "x" }, timeoutSeconds: 60 })
        : execution({ id, status: ExecutionStatus.RUNNING }),
    );
    api.runJob.mockResolvedValue(execution({ id: NEW_ID, status: ExecutionStatus.PENDING }));
    const { history } = renderConsole(`/executions/${ID}`, api);
    const button = await screen.findByRole("button", { name: "Re-run" });
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));

    confirm.mockReturnValueOnce(false);
    fireEvent.click(button);
    expect(api.runJob).not.toHaveBeenCalled();

    fireEvent.click(button);
    expect(confirm).toHaveBeenLastCalledWith("Run extract again with the same input?");
    await waitFor(() => expect(history.location.pathname).toBe(`/executions/${NEW_ID}`));
    expect(api.getJob).toHaveBeenCalledWith("extract");
    expect(api.runJob).toHaveBeenCalledWith(
      "extract",
      { input: { day: "x" }, timeoutSeconds: 60 },
      expect.any(String),
    );
    expect(await screen.findByRole("button", { name: "Stop" })).toBeDefined();
  });

  it("sends no override when the execution used the job's own values", async () => {
    const api = fakeApi();
    api.getExecution.mockResolvedValue(execution());
    api.runJob.mockResolvedValue(execution({ id: NEW_ID }));
    renderConsole(`/executions/${ID}`, api);
    const button = await screen.findByRole("button", { name: "Re-run" });
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(button);
    await waitFor(() => expect(api.runJob).toHaveBeenCalledWith("extract", {}, expect.any(String)));
  });

  it("says which values cannot be kept when the job does not allow overriding them", async () => {
    const api = fakeApi();
    api.getJob.mockResolvedValue(job({ manualRun: { overridable: [] } }));
    api.getExecution.mockResolvedValue(execution({ input: { day: "x" }, timeoutSeconds: 60 }));
    api.runJob.mockResolvedValue(execution({ id: NEW_ID }));
    renderConsole(`/executions/${ID}`, api);
    const button = await screen.findByRole("button", { name: "Re-run" });
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(button);
    expect(confirm).toHaveBeenLastCalledWith(
      "Run extract again with the same input?\n\nThe job does not allow overriding input, timeoutSeconds, so its current values are used.",
    );
    await waitFor(() => expect(api.runJob).toHaveBeenCalledWith("extract", {}, expect.any(String)));
  });

  it("shows why a re-run failed", async () => {
    const api = fakeApi();
    api.getExecution.mockResolvedValue(execution());
    api.runJob.mockRejectedValue(new ApiError(409, "POST /jobs/extract/run failed: 409 (busy)"));
    renderConsole(`/executions/${ID}`, api);
    const button = await screen.findByRole("button", { name: "Re-run" });
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(button);
    expect((await screen.findByRole("alert")).textContent).toContain("409 (busy)");
  });

  it("is not offered while the execution runs, nor to viewers", async () => {
    const api = fakeApi();
    api.getExecution.mockResolvedValue(execution({ status: ExecutionStatus.RUNNING }));
    renderConsole(`/executions/${ID}`, api);
    await screen.findByRole("button", { name: "Stop" });
    expect(screen.queryByRole("button", { name: "Re-run" })).toBeNull();
    cleanup();

    const viewing = fakeApi(viewer);
    viewing.getExecution.mockResolvedValue(execution());
    renderConsole(`/executions/${ID}`, viewing);
    await screen.findByText("Summary");
    expect(screen.queryByRole("button", { name: "Re-run" })).toBeNull();
    expect(viewing.getJob).not.toHaveBeenCalled();
  });
});

describe("a running execution", () => {
  it("counts its duration up each second", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date("2026-10-24T01:01:00.000Z"));
    const api = fakeApi();
    api.getExecution.mockResolvedValue(
      execution({ status: ExecutionStatus.RUNNING, finishedAt: undefined }),
    );
    renderConsole(`/executions/${ID}`, api);
    expect(await screen.findByText("1m")).toBeDefined();
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(screen.getByText("1m 1s")).toBeDefined();
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(screen.getByText("1m 2s")).toBeDefined();
  });
});

describe("logs", () => {
  const event = (timestamp: number, message: string) => ({ timestamp, message });

  it("shows the tail and loads older pages on demand", async () => {
    const api = fakeApi();
    api.getLogs
      .mockResolvedValueOnce({ events: [event(2, "last")], olderToken: "o1", running: false })
      .mockResolvedValueOnce({ events: [event(1, "older")], running: false });
    renderConsole(`/executions/${ID}`, api);
    const lines = await screen.findByRole("list", { name: "log events" });
    expect(api.getLogs).toHaveBeenCalledWith(ID, { tail: true });
    expect(lines.textContent).toBe(`${formatLogTime(2)}last`);
    fireEvent.click(screen.getByRole("button", { name: "Load older" }));
    await waitFor(() => expect(lines.textContent).toContain("older"));
    expect(api.getLogs).toHaveBeenLastCalledWith(ID, { olderToken: "o1" });
    expect(lines.firstElementChild?.textContent).toContain("older");
    expect(screen.queryByRole("button", { name: "Load older" })).toBeNull();
  });

  it("keeps the latest events only, up to a limit", { timeout: 30_000 }, async () => {
    const api = fakeApi();
    const many = (from: number, count: number) =>
      Array.from({ length: count }, (_, i) => event(from + i, `line ${from + i}`));
    api.getLogs
      .mockResolvedValueOnce({ events: many(4000, 1000), olderToken: "o1", running: false })
      .mockResolvedValueOnce({ events: many(0, 4000), olderToken: "o2", running: false })
      .mockResolvedValueOnce({ events: many(-200, 200), olderToken: "o3", running: false });
    renderConsole(`/executions/${ID}`, api);
    const lines = await screen.findByRole("list", { name: "log events" });
    fireEvent.click(screen.getByRole("button", { name: "Load older" }));
    // Rendering thousands of lines takes a while.
    const slow = { timeout: 10_000 };
    await waitFor(() => expect(lines.children).toHaveLength(MAX_EVENTS), slow);
    expect(screen.getByRole("button", { name: "Load older" })).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Load older" }));
    expect(await screen.findByText("Showing the latest 5,000 events.", {}, slow)).toBeDefined();
    expect(lines.children).toHaveLength(MAX_EVENTS);
    expect(lines.firstElementChild?.textContent).toContain("line 0");
    expect(screen.queryByRole("button", { name: "Load older" })).toBeNull();
  });

  it("says when there are no events, and shows errors", async () => {
    const api = fakeApi();
    renderConsole(`/executions/${ID}`, api);
    expect(await screen.findByText("No log events.")).toBeDefined();
    cleanup();
    api.getLogs.mockRejectedValue(new ApiError(400, "GET logs failed: 400"));
    renderConsole(`/executions/${ID}`, api);
    expect((await screen.findByRole("alert")).textContent).toBe("GET logs failed: 400");
    cleanup();
    api.getLogs.mockRejectedValue("offline");
    renderConsole(`/executions/${ID}`, api);
    expect((await screen.findByRole("alert")).textContent).toBe("offline");
  });

  it("follows new events while the execution runs, and reads once more when it ends", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const api = fakeApi();
    let status = ExecutionStatus.RUNNING;
    api.getExecution.mockImplementation(async (id) =>
      execution({ id, status, finishedAt: undefined }),
    );
    api.getLogs
      .mockResolvedValueOnce({ events: [], running: true })
      .mockResolvedValueOnce({ events: [event(5, "started")], running: true })
      .mockResolvedValueOnce({
        // The last millisecond again (`since` is inclusive), and a new event.
        events: [event(5, "started"), event(9, "done")],
        running: false,
      })
      .mockResolvedValue({ events: [], running: false });
    renderConsole(`/executions/${ID}`, api);
    expect(await screen.findByText("No log events yet.")).toBeDefined();
    expect(screen.getByText("Following new events…")).toBeDefined();

    await act(() => vi.advanceTimersByTimeAsync(FOLLOW_INTERVAL_MS));
    expect(api.getLogs).toHaveBeenNthCalledWith(1, ID, { tail: true });
    expect(api.getLogs).toHaveBeenNthCalledWith(2, ID, { tail: true });
    const lines = await screen.findByRole("list", { name: "log events" });
    expect(lines.textContent).toContain("started");

    // It ends: the logs are read once more (whether the follow timer or the end comes first),
    // and no longer followed.
    status = ExecutionStatus.SUCCEEDED;
    await act(() => vi.advanceTimersByTimeAsync(FOLLOW_INTERVAL_MS));
    await waitFor(() => expect(screen.queryByText("Following new events…")).toBeNull());
    expect(api.getLogs).toHaveBeenNthCalledWith(3, ID, { since: 5 });
    await waitFor(() => expect(lines.textContent).toContain("done"));
    expect(lines.querySelectorAll("li")).toHaveLength(2);
    const calls = api.getLogs.mock.calls.length;
    await act(() => vi.advanceTimersByTimeAsync(FOLLOW_INTERVAL_MS * 3));
    expect(api.getLogs.mock.calls.length).toBeLessThanOrEqual(calls + 1);
  });

  it("catches up with a burst of new events, a few pages at a time", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const api = fakeApi();
    api.getExecution.mockResolvedValue(execution({ status: ExecutionStatus.RUNNING }));
    let n = 0;
    api.getLogs.mockImplementation(async () => {
      n++;
      return { events: [event(n, `e${n}`)], nextToken: `t${n}`, running: true };
    });
    renderConsole(`/executions/${ID}`, api);
    await waitFor(() => expect(api.getLogs).toHaveBeenCalledTimes(20));
    expect(api.getLogs).toHaveBeenNthCalledWith(2, ID, { nextToken: "t1" });
    // The rest on the next follow.
    await act(() => vi.advanceTimersByTimeAsync(FOLLOW_INTERVAL_MS));
    expect(api.getLogs).toHaveBeenNthCalledWith(21, ID, { nextToken: "t20" });
  });
});
