import { fromJson, type JsonValue } from "@bufbuild/protobuf";
import { ValueSchema } from "@bufbuild/protobuf/wkt";
import { ActorType } from "@job-jockey/proto";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ApiError } from "../src/query.ts";
import { auditLog, configRevision, fakeApi, renderConsole, searchOf } from "./support/console.tsx";

afterEach(cleanup);

const entry = (resourceType: string, resourceId?: string, detail?: JsonValue) =>
  auditLog({
    id: crypto.randomUUID(),
    actor: "client:ci",
    actorType: ActorType.CLIENT,
    action: "execution.stop",
    resourceType,
    resourceId,
    detail: detail === undefined ? undefined : fromJson(ValueSchema, detail),
  });

describe("audit log", () => {
  it("lists who did what, linking each resource, filtered by action in the address", async () => {
    const api = fakeApi();
    api.listAuditLogs.mockResolvedValue({
      items: [
        entry("execution", "01a17859-5f6f-7f3a-8da8-e799dcdb4917", { job: "extract" }),
        entry("pipeline_run", "22222222-2222-4222-8222-222222222222"),
        entry("config_revision", "33333333-3333-4333-8333-333333333333"),
        entry("schedule", "job/extract/every-minute"),
        entry("schedule", "pipeline/etl/nightly"),
        entry("schedule", "odd"),
        entry("other", "44444444-4444-4444-8444-444444444444"),
        entry("other"),
      ],
      nextCursor: "c1",
    });
    const { history } = renderConsole("/audit?action=nope", api);
    expect(await screen.findByText('{"job":"extract"}')).toBeDefined();
    expect(api.listAuditLogs).toHaveBeenCalledWith({});
    // UUIDv7 ids show their random end, not the time they start with; the full id on hover.
    const execution = screen.getByRole("link", { name: "dcdb4917" });
    expect(execution.getAttribute("href")).toBe("/executions/01a17859-5f6f-7f3a-8da8-e799dcdb4917");
    expect(screen.getByTitle("01a17859-5f6f-7f3a-8da8-e799dcdb4917")).toBeDefined();
    expect(screen.getByRole("link", { name: "22222222" }).getAttribute("href")).toBe(
      "/pipeline-runs/22222222-2222-4222-8222-222222222222",
    );
    expect(screen.getByText("44444444")).toBeDefined();
    // Schedules by their key, linking the job or pipeline.
    expect(screen.getByRole("link", { name: "extract" }).getAttribute("href")).toBe(
      "/jobs/extract",
    );
    expect(screen.getByRole("link", { name: "etl" }).getAttribute("href")).toBe("/pipelines/etl");
    expect(screen.getByText("schedule odd")).toBeDefined();

    fireEvent.change(screen.getByLabelText("Action"), { target: { value: "config.apply" } });
    await waitFor(() => expect(searchOf(history)).toEqual({ action: "config.apply" }));
    fireEvent.click(await screen.findByRole("button", { name: "Older" }));
    await waitFor(() =>
      expect(api.listAuditLogs).toHaveBeenLastCalledWith({ action: "config.apply", cursor: "c1" }),
    );
    fireEvent.change(screen.getByLabelText("Action"), { target: { value: "" } });
    await waitFor(() => expect(searchOf(history)).toEqual({}));

    fireEvent.click(await screen.findByRole("link", { name: "33333333" }));
    await waitFor(() =>
      expect(history.location.pathname).toBe(
        "/config-revisions/33333333-3333-4333-8333-333333333333",
      ),
    );
    expect(await screen.findByText("0123456789abcdef")).toBeDefined();
    expect(screen.getByText("timeoutSec")).toBeDefined();
    expect(screen.getByText("600")).toBeDefined();
  });

  it("says when nothing was recorded, and when a revision changed nothing", async () => {
    const api = fakeApi();
    api.listAuditLogs.mockResolvedValue({ items: [] });
    api.getConfigRevision.mockResolvedValue(configRevision({ id: "r", changes: [] }));
    renderConsole("/audit", api);
    expect(await screen.findByText("Nothing has been recorded.")).toBeDefined();
    cleanup();
    renderConsole("/config-revisions/r", api);
    expect(await screen.findByText("Nothing changed.")).toBeDefined();
    cleanup();
    api.getConfigRevision.mockRejectedValue(
      new ApiError(404, "GET /config/revisions/x failed: 404"),
    );
    renderConsole("/config-revisions/x", api);
    expect((await screen.findByRole("alert")).textContent).toBe(
      "GET /config/revisions/x failed: 404",
    );
  });
});
