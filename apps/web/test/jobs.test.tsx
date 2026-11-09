import { ScheduleTargetType } from "@job-jockey/proto";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../src/query.ts";
import { fakeApi, job, renderConsole, searchOf, viewer } from "./support/console.tsx";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("jobs", () => {
  it("lists the jobs with links to each", async () => {
    const api = fakeApi();
    api.listJobs.mockResolvedValue([
      job(),
      job({ name: "load", schedules: [], description: undefined }),
      job({
        name: "paused",
        schedules: [
          {
            targetType: ScheduleTargetType.JOB,
            target: "paused",
            name: "hourly",
            expression: "rate(1 hour)",
            timezone: "UTC",
            enabled: false,
            input: {},
          },
        ],
      }),
    ]);
    const { history } = renderConsole("/jobs", api);
    const link = await screen.findByRole("link", { name: "load" });
    expect(screen.getByText("rate(5 minutes)").closest("del")).toBeNull();
    expect(screen.getByText("rate(1 hour)").closest("del")).not.toBeNull();
    fireEvent.click(link);
    await waitFor(() => expect(history.location.pathname).toBe("/jobs/load"));
  });

  it("shows the executions running and pending, and reads the list again until they finish", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const api = fakeApi();
    api.listJobs
      .mockResolvedValueOnce([job({ runningCount: 2, pendingCount: 1 }), job({ name: "load" })])
      .mockResolvedValue([job(), job({ name: "load" })]);
    const { history } = renderConsole("/jobs", api);
    const running = await screen.findByRole("link", { name: "2 running" });
    expect(screen.getByRole("link", { name: "1 pending" })).toBeDefined();
    expect(screen.getAllByRole("link", { name: /running|pending/ })).toHaveLength(2);
    fireEvent.click(running);
    await waitFor(() => expect(history.location.pathname).toBe("/executions"));
    expect(searchOf(history)).toEqual({ job: "extract", status: "RUNNING" });
    history.back();
    await screen.findByRole("link", { name: "load" });
    await act(() => vi.advanceTimersByTimeAsync(3000));
    await waitFor(() => expect(screen.queryByText("2 running")).toBeNull());
    const calls = api.listJobs.mock.calls.length;
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(api.listJobs).toHaveBeenCalledTimes(calls);
    vi.useRealTimers();
  });

  it("says how jobs are added when there are none", async () => {
    const api = fakeApi();
    api.listJobs.mockResolvedValue([]);
    renderConsole("/jobs", api);
    expect(await screen.findByText(/No jobs\. Jobs are defined in config\/jobs/)).toBeDefined();
  });

  it("shows a job's definition, schedules and recent executions", async () => {
    const { api } = renderConsole("/jobs/extract");
    expect(await screen.findByText("Extracts things")).toBeDefined();
    expect(screen.getByText("up to 2 times, 30s × 2^n")).toBeDefined();
    expect(screen.getByText("skip (max 1)")).toBeDefined();
    expect(screen.getByLabelText("input").textContent).toContain('"step": "extract"');
    expect(screen.getByText("every-5-minutes")).toBeDefined();
    expect(screen.getByText("Keeps the extract fresh")).toBeDefined();
    expect(await screen.findByRole("link", { name: "11111111" })).toBeDefined();
    expect(api.listExecutions).toHaveBeenCalledWith({ job: "extract", limit: 20 });
  });

  it("charts the duration of the recent executions, each opening the execution", async () => {
    const { history } = renderConsole("/jobs/extract");
    const chart = await screen.findByRole("group", { name: "Duration of recent executions" });
    const [mark] = within(chart).getAllByRole("button");
    expect(mark?.getAttribute("aria-label")).toMatch(/^SUCCEEDED, 5s/);
    fireEvent.click(mark as Element);
    await waitFor(() => expect(history.location.pathname).toMatch(/^\/executions\/[0-9a-f-]+$/));
  });

  it("shows the job's config file on request, and copies it", async () => {
    const writeText = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("no"));
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    renderConsole("/jobs/extract");
    const toggle = await screen.findByRole("button", { name: "Show config file" });
    expect(screen.queryByLabelText("config/jobs/extract.yaml")).toBeNull();
    fireEvent.click(toggle);
    const file = screen.getByLabelText("config/jobs/extract.yaml");
    expect(file.querySelector("pre > code")?.textContent).toContain("kind: Job\n");
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    expect((await screen.findByRole("status")).textContent).toBe("Copied.");
    expect(writeText).toHaveBeenCalledWith(expect.stringMatching(/^apiVersion: job-jockey\/v1\n/));
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Could not copy."));
    fireEvent.click(screen.getByRole("button", { name: "Hide config file" }));
    expect(screen.queryByLabelText("config/jobs/extract.yaml")).toBeNull();
  });

  it("shows jobs without retries, schedules or overrides", async () => {
    const api = fakeApi();
    api.getJob.mockResolvedValue(
      job({
        description: undefined,
        retry: { maxAttempts: 0, intervalSeconds: 30, backoffRate: 2 },
        logGroup: undefined,
        schedules: [],
        manualRun: { overridable: [] },
      }),
    );
    api.listExecutions.mockResolvedValue({ items: [] });
    renderConsole("/jobs/extract", api);
    expect(await screen.findByText("from the task definition")).toBeDefined();
    expect(screen.getByText(/No schedules/)).toBeDefined();
    expect(screen.getByText(/nothing may be overridden/)).toBeDefined();
    expect(await screen.findByText("No executions.")).toBeDefined();
  });

  it("runs the job with overrides and opens the execution", async () => {
    const { api, history } = renderConsole("/jobs/extract");
    const form = (await screen.findByRole("button", { name: "Run now" })).closest(
      "form",
    ) as HTMLFormElement;
    fireEvent.change(within(form).getByLabelText(/Input/), {
      target: { value: '{"day": "2026-10-23"}' },
    });
    fireEvent.change(within(form).getByLabelText(/Timeout/), { target: { value: "60" } });
    fireEvent.submit(form);
    await waitFor(() =>
      expect(history.location.pathname).toBe("/executions/55555555-5555-4555-8555-555555555555"),
    );
    expect(api.runJob).toHaveBeenCalledWith(
      "extract",
      { input: { day: "2026-10-23" }, timeoutSeconds: 60 },
      expect.stringMatching(/^[0-9a-f-]{36}$/),
    );
  });

  it("starts the form at the job's defaults, and runs with them when nothing is changed", async () => {
    const { api } = renderConsole("/jobs/extract");
    const form = (await screen.findByRole("button", { name: "Run now" })).closest(
      "form",
    ) as HTMLFormElement;
    const input = within(form).getByLabelText(/Input/) as HTMLTextAreaElement;
    expect(JSON.parse(input.value)).toEqual({ step: "extract" });
    expect((within(form).getByLabelText(/Timeout/) as HTMLInputElement).value).toBe("300");
    fireEvent.submit(form);
    await waitFor(() => expect(api.runJob).toHaveBeenCalledWith("extract", {}, expect.any(String)));
  });

  it("replaces the job's input, even with an empty one", async () => {
    const { api } = renderConsole("/jobs/extract");
    const form = (await screen.findByRole("button", { name: "Run now" })).closest(
      "form",
    ) as HTMLFormElement;
    fireEvent.change(within(form).getByLabelText(/Input/), { target: { value: "{}" } });
    fireEvent.submit(form);
    await waitFor(() =>
      expect(api.runJob).toHaveBeenCalledWith("extract", { input: {} }, expect.any(String)),
    );
  });

  it("sends only the fields changed from the defaults", async () => {
    const { api } = renderConsole("/jobs/extract");
    const form = (await screen.findByRole("button", { name: "Run now" })).closest(
      "form",
    ) as HTMLFormElement;
    fireEvent.change(within(form).getByLabelText(/Timeout/), { target: { value: "60" } });
    fireEvent.submit(form);
    await waitFor(() =>
      expect(api.runJob).toHaveBeenCalledWith(
        "extract",
        { timeoutSeconds: 60 },
        expect.any(String),
      ),
    );
  });

  it("checks the overrides before sending them", async () => {
    const { api } = renderConsole("/jobs/extract");
    const button = await screen.findByRole("button", { name: "Run now" });
    const form = button.closest("form") as HTMLFormElement;
    const input = within(form).getByLabelText(/Input/);
    for (const [value, message] of [
      ["{nope", "Input must be valid JSON."],
      ["[1]", "Input must be a JSON object."],
      ["null", "Input must be a JSON object."],
    ]) {
      fireEvent.change(input, { target: { value } });
      fireEvent.submit(form);
      expect((await within(form).findByRole("alert")).textContent).toBe(message);
    }
    fireEvent.change(input, { target: { value: "" } });
    fireEvent.change(within(form).getByLabelText(/Timeout/), { target: { value: "1.5" } });
    fireEvent.submit(form);
    expect((await within(form).findByRole("alert")).textContent).toBe(
      "Timeout must be a whole number of seconds.",
    );
    expect(api.runJob).not.toHaveBeenCalled();
  });

  it("shows why a run was refused, and keeps the key for a retry", async () => {
    const api = fakeApi();
    api.runJob.mockRejectedValueOnce(
      new ApiError(400, "POST /jobs/extract/runs failed: 400 (not allowed)"),
    );
    renderConsole("/jobs/extract", api);
    fireEvent.click(await screen.findByRole("button", { name: "Run now" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "POST /jobs/extract/runs failed: 400 (not allowed)",
    );
    fireEvent.click(screen.getByRole("button", { name: "Run now" }));
    await waitFor(() => expect(api.runJob).toHaveBeenCalledTimes(2));
    expect(api.runJob.mock.calls[1]?.[2]).toBe(api.runJob.mock.calls[0]?.[2]);
  });

  it("does not offer runs to viewers", async () => {
    renderConsole("/jobs/extract", fakeApi(viewer));
    expect(await screen.findByText(/Running needs the operator role/)).toBeDefined();
    expect(screen.queryByRole("button", { name: "Run now" })).toBeNull();
  });

  it("shows API errors, such as a job that does not exist", async () => {
    const api = fakeApi();
    api.getJob.mockRejectedValue(new ApiError(404, "GET /jobs/nope failed: 404"));
    renderConsole("/jobs/nope", api);
    expect((await screen.findByRole("alert")).textContent).toBe("GET /jobs/nope failed: 404");
  });
});
