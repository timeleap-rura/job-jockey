import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.tsx";
import type { Api } from "../src/api.ts";

afterEach(cleanup);

const renderApp = (response: Response, onLogout = vi.fn()) => {
  const api = { api: { v1: { me: { $get: async () => response } } } } as unknown as Api;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <App api={api} onLogout={onLogout} />
    </QueryClientProvider>,
  );
  return { onLogout };
};

describe("App", () => {
  it("shows the signed-in principal", async () => {
    renderApp(Response.json({ type: "user", username: "google_alice", roles: ["operator"] }));
    expect(screen.getByText("Loading…")).toBeDefined();
    expect(await screen.findByText(/google_alice/)).toBeDefined();
  });

  it("shows API errors as ApiError with the status", async () => {
    renderApp(new Response("", { status: 403 }));
    expect((await screen.findByRole("alert")).textContent).toBe("GET /me failed: 403");
  });

  it("logs out", () => {
    const { onLogout } = renderApp(Response.json({}));
    fireEvent.click(screen.getByRole("button", { name: "Logout" }));
    expect(onLogout).toHaveBeenCalledOnce();
  });
});
