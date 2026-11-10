import { ExecutionStatus } from "@job-jockey/proto";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DurationChart, durationTicks, formatRunSeconds } from "../src/DurationChart.tsx";
import { ts } from "./support/console.tsx";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const run = (id: string, status: ExecutionStatus, start: string, end?: string) => ({
  id,
  status,
  startedAt: ts(start),
  ...(end ? { finishedAt: ts(end) } : {}),
});

describe("durationTicks", () => {
  it("steps the axis by a round duration, up to the longest", () => {
    expect(durationTicks(1)).toEqual([0, 1]);
    expect(durationTicks(7)).toEqual([0, 2, 4, 6, 8]);
    expect(durationTicks(90)).toEqual([0, 30, 60, 90]);
    expect(durationTicks(3700)).toEqual([0, 1800, 3600, 5400]);
    expect(durationTicks(86400 * 9)).toEqual([0, 86400 * 3, 86400 * 6, 86400 * 9]);
  });
});

describe("formatRunSeconds", () => {
  it("keeps tenths of a second under 10s", () => {
    expect(formatRunSeconds(0.43)).toBe("0.4s");
    expect(formatRunSeconds(5)).toBe("5s");
    expect(formatRunSeconds(90)).toBe("1m 30s");
  });
});

describe("DurationChart", () => {
  it("draws a line through a point per started run, oldest first, and opens one on click or Enter", () => {
    const onOpen = vi.fn();
    const { container } = render(
      <DurationChart
        label="Duration of recent executions"
        onOpen={onOpen}
        items={[
          { id: "pending-1", status: ExecutionStatus.PENDING },
          run("bbbbbbbb-2", ExecutionStatus.FAILED, "2026-10-24T02:00:00Z", "2026-10-24T02:01:30Z"),
          run(
            "aaaaaaaa-1",
            ExecutionStatus.SUCCEEDED,
            "2026-10-24T01:00:00Z",
            "2026-10-24T01:00:05Z",
          ),
        ]}
      />,
    );
    const chart = screen.getByRole("group", { name: "Duration of recent executions" });
    const marks = within(chart).getAllByRole("button");
    expect(marks.map((m) => m.getAttribute("aria-label")?.split(", started")[0])).toEqual([
      "SUCCEEDED, 5s",
      "FAILED, 1m 30s",
    ]);
    expect(screen.getByText("SUCCEEDED", { selector: "li" })).toBeDefined();
    expect(screen.getByText(/FAILED/, { selector: "li" })).toBeDefined();
    expect(within(chart).getByText("1m 30s")).toBeDefined();
    // One line, through both points, rising from the shorter run to the longer.
    const points = [...container.querySelectorAll("circle.chart-point")];
    expect(points.map((c) => c.getAttribute("class"))).toEqual([
      "chart-point tone-ok",
      "chart-point tone-bad",
    ]);
    const cy = points.map((c) => Number(c.getAttribute("cy")));
    expect(cy[1]).toBeLessThan(cy[0] as number);
    const line = container.querySelectorAll("path.chart-line");
    expect(line).toHaveLength(1);
    expect(line[0]?.getAttribute("d")?.match(/[ML]/g)).toEqual(["M", "L"]);

    fireEvent.pointerEnter(marks[1] as Element);
    const tooltip = screen.getByRole("tooltip");
    expect(container.querySelector("line.chart-crosshair")).not.toBeNull();
    expect(tooltip.textContent).toContain("1m 30s");
    expect(tooltip.textContent).toContain("FAILED");
    fireEvent.pointerLeave(marks[1] as Element);
    expect(screen.queryByRole("tooltip")).toBeNull();

    fireEvent.click(marks[0] as Element);
    fireEvent.keyDown(marks[1] as Element, { key: "Enter" });
    fireEvent.keyDown(marks[1] as Element, { key: "a" });
    expect(onOpen.mock.calls).toEqual([["aaaaaaaa-1"], ["bbbbbbbb-2"]]);
  });

  it("counts a running run up", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-10-24T01:00:10Z") });
    render(
      <DurationChart
        label="runs"
        onOpen={() => {}}
        items={[run("r", ExecutionStatus.RUNNING, "2026-10-24T01:00:00Z")]}
      />,
    );
    const mark = screen.getByRole("button");
    expect(mark.getAttribute("aria-label")).toMatch(/^RUNNING, 10s/);
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(mark.getAttribute("aria-label")).toMatch(/^RUNNING, 15s/);
  });

  it("draws nothing before any run has started", () => {
    const { container } = render(
      <DurationChart
        label="runs"
        onOpen={() => {}}
        items={[{ id: "p", status: ExecutionStatus.PENDING }]}
      />,
    );
    expect(container.innerHTML).toBe("");
  });
});
