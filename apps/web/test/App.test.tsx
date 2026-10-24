import { create } from "@bufbuild/protobuf";
import { MeSchema, Permission } from "@job-jockey/proto";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ApiError } from "../src/query.ts";
import { fakeApi, renderConsole, viewer } from "./support/console.tsx";

afterEach(cleanup);

describe("App", () => {
  it("shows the signed-in user and the navigation, starting on the jobs", async () => {
    const { history } = renderConsole("/");
    expect(screen.getByText("Loading…")).toBeDefined();
    const user = await screen.findByRole("region", { name: "signed in user" });
    expect(within(user).getByText("google_alice")).toBeDefined();
    expect(within(user).getByText("(operator)")).toBeDefined();
    expect(await screen.findByRole("heading", { name: "Jobs" })).toBeDefined();
    expect(history.location.pathname).toBe("/jobs");
    const nav = screen.getByRole("navigation", { name: "main" });
    expect([...nav.querySelectorAll("a")].map((a) => a.textContent)).toEqual([
      "Jobs",
      "Pipelines",
      "Executions",
      "Pipeline runs",
      "Audit log",
    ]);
  });

  it("names M2M clients by id with their permissions", async () => {
    renderConsole(
      "/jobs",
      fakeApi(
        create(MeSchema, {
          principal: { case: "client", value: { id: "ci", permissions: [Permission.READ] } },
        }),
      ),
    );
    const user = await screen.findByRole("region", { name: "signed in user" });
    expect(within(user).getByText("client ci")).toBeDefined();
    expect(within(user).getByText("(read)")).toBeDefined();
  });

  it("shows why the principal could not be loaded, and can still log out", async () => {
    const api = fakeApi();
    api.me.mockRejectedValue(new ApiError(403, "GET /me failed: 403 (forbidden)"));
    const { onLogout } = renderConsole("/", api);
    expect((await screen.findByRole("alert")).textContent).toBe("GET /me failed: 403 (forbidden)");
    fireEvent.click(screen.getByRole("button", { name: "Logout" }));
    expect(onLogout).toHaveBeenCalledOnce();
  });

  it("logs out from the header", async () => {
    const { onLogout } = renderConsole("/jobs", fakeApi(viewer));
    fireEvent.click(await screen.findByRole("button", { name: "Logout" }));
    expect(onLogout).toHaveBeenCalledOnce();
  });

  it("shows a not found page for unknown addresses, keeping the address", async () => {
    const { history } = renderConsole("/nope?x=1");
    expect(await screen.findByRole("heading", { name: "Not found" })).toBeDefined();
    await waitFor(() => expect(history.location.href).toBe("/nope?x=1"));
  });
});
