import { describe, expect, test } from "vitest";
import { loadConfig } from "../src/config/load.ts";
import type { DesiredState } from "../src/config/model.ts";
import {
  type CurrentState,
  canonicalJson,
  computePlan,
  emptyState,
  type Plan,
} from "../src/config/plan.ts";
import { renderErrors, renderPlan, summarize } from "../src/config/render.ts";
import { baseFiles } from "./support/config.ts";

const desired = (): DesiredState => {
  const result = loadConfig(baseFiles(), "dev");
  if (!result.ok) throw new Error(JSON.stringify(result.errors));
  return result.state;
};

// What the database would hold after applying `state`.
function applied(state: DesiredState): CurrentState {
  let n = 0;
  const id = () => `id-${n++}`;
  const withIds = <T extends { schedules: object[] }>(t: T) => ({
    ...t,
    id: id(),
    schedules: t.schedules.map((s) => ({ ...s, id: id(), schedulerName: "x" })),
  });
  return {
    jobs: state.jobs.map(withIds) as CurrentState["jobs"],
    pipelines: state.pipelines.map(withIds) as CurrentState["pipelines"],
    destinations: state.destinations.map((d) => ({ ...d, id: id() })),
  };
}

describe("computePlan", () => {
  test("creates everything on an empty database", () => {
    expect(computePlan(emptyState(), desired()).changes).toEqual([
      { kind: "destination", name: "alerts", action: "create", fields: [] },
      { kind: "job", name: "ingest", action: "create", fields: [] },
      { kind: "job", name: "report", action: "create", fields: [] },
      { kind: "pipeline", name: "nightly", action: "create", fields: [] },
      { kind: "schedule", name: "job/ingest/hourly", action: "create", fields: [] },
      { kind: "schedule", name: "pipeline/nightly/nightly", action: "create", fields: [] },
    ]);
  });

  test("is empty when the database matches, regardless of jsonb key order", () => {
    const current = applied(desired());
    const job = current.jobs[0]!;
    // jsonb does not keep key order.
    job.retry = { backoffRate: 2, intervalSeconds: 30, maxAttempts: 0 };
    expect(computePlan(current, desired()).changes).toEqual([]);
  });

  test("reports the changed fields of updates", () => {
    const current = applied(desired());
    const next = desired();
    next.jobs[0]!.timeoutSec = 900;
    next.jobs[0]!.schedules[0]!.enabled = false;
    next.destinations[0]!.channelLabel = "#renamed";
    expect(computePlan(current, next).changes).toEqual([
      {
        kind: "destination",
        name: "alerts",
        action: "update",
        fields: [{ field: "channelLabel", before: "#alerts", after: "#renamed" }],
      },
      {
        kind: "job",
        name: "ingest",
        action: "update",
        fields: [{ field: "timeoutSec", before: 3600, after: 900 }],
      },
      {
        kind: "schedule",
        name: "job/ingest/hourly",
        action: "update",
        fields: [{ field: "enabled", before: true, after: false }],
      },
    ]);
  });

  test("deletes what is no longer in the config, including the schedules of deleted targets", () => {
    const current = applied(desired());
    const next = desired();
    next.jobs = next.jobs.filter((j) => j.name !== "ingest");
    next.pipelines = [];
    next.destinations = [];
    expect(computePlan(current, next).changes).toEqual([
      { kind: "destination", name: "alerts", action: "delete", fields: [] },
      { kind: "job", name: "ingest", action: "delete", fields: [] },
      { kind: "pipeline", name: "nightly", action: "delete", fields: [] },
      { kind: "schedule", name: "job/ingest/hourly", action: "delete", fields: [] },
      { kind: "schedule", name: "pipeline/nightly/nightly", action: "delete", fields: [] },
    ]);
  });
});

test("canonicalJson sorts keys at every level but keeps array order", () => {
  expect(canonicalJson({ b: 1, a: { d: [2, 1], c: null } })).toBe(
    '{"a":{"c":null,"d":[2,1]},"b":1}',
  );
  expect(canonicalJson(undefined)).toBe("null");
});

describe("rendering", () => {
  const plan: Plan = {
    changes: [
      { kind: "job", name: "a", action: "create", fields: [] },
      {
        kind: "job",
        name: "b",
        action: "update",
        fields: [
          { field: "timeoutSec", before: 1, after: 2 },
          { field: "description", before: undefined, after: "with `ticks`" },
        ],
      },
      { kind: "schedule", name: "job/c/s", action: "delete", fields: [] },
    ],
  };

  test("summarizes counts", () => {
    expect(summarize(plan)).toBe("1 to create, 1 to update, 1 to delete");
  });

  test("renders text", () => {
    expect(renderPlan(plan, "text")).toBe(
      [
        "+ job a",
        "~ job b",
        "    timeoutSec: 1 -> 2",
        '    description: (none) -> "with `ticks`"',
        "- schedule job/c/s",
        "",
        "Plan: 1 to create, 1 to update, 1 to delete.",
        "",
      ].join("\n"),
    );
    expect(renderPlan({ changes: [] }, "text")).toBe("No changes.\n");
  });

  test("renders Markdown with details for updates", () => {
    const md = renderPlan(plan, "markdown");
    expect(md).toContain("**Plan: 1 to create, 1 to update, 1 to delete**");
    expect(md).toContain("| `+` | job | `a` |  |");
    expect(md).toContain("| `~` | job | `b` | `timeoutSec`, `description` |");
    expect(md).toContain("<details><summary>job <code>b</code></summary>");
    // Backticks in values would break the inline code.
    expect(md).toContain("- `description`: `(none)` → `\"with 'ticks'\"`");
    expect(renderPlan({ changes: [] }, "markdown")).toBe("No changes.");
  });

  test("truncates long values", () => {
    const long: Plan = {
      changes: [
        {
          kind: "job",
          name: "a",
          action: "update",
          fields: [{ field: "x", before: "a".repeat(300), after: 1 }],
        },
      ],
    };
    expect(renderPlan(long, "text")).toContain(`x: "${"a".repeat(199)}… -> 1`);
  });

  test("renders errors", () => {
    const errors = [
      { file: "jobs/a.yaml", path: "spec.x", message: "bad `x`" },
      { file: "envs/dev.yaml", path: "", message: "missing" },
    ];
    expect(renderErrors(errors, "text")).toBe(
      "error: jobs/a.yaml (spec.x): bad `x`\nerror: envs/dev.yaml: missing\n",
    );
    expect(renderErrors(errors, "markdown")).toBe(
      "**2 errors**\n\n- `jobs/a.yaml (spec.x)`: bad 'x'\n- `envs/dev.yaml`: missing",
    );
    expect(renderErrors(errors.slice(0, 1), "markdown")).toMatch(/^\*\*1 error\*\*/);
  });
});
