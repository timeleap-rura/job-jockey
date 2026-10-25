import { useQuery } from "@tanstack/react-query";
import { type RouterHistory, RouterProvider } from "@tanstack/react-router";
import { useState } from "react";
import { ConsoleContext, ErrorMessage, Loading } from "./components.tsx";
import type { ConsoleApi } from "./data.ts";
import { createConsoleRouter } from "./router.tsx";

// Loads the signed-in principal (its permissions decide what the screens offer), then the screens.
export const App = ({
  api,
  onLogout,
  traceUrl,
  history,
}: {
  api: ConsoleApi;
  onLogout: () => void;
  traceUrl?: (traceId: string) => string | null;
  // The browser's by default; tests pass a memory history.
  history?: RouterHistory;
}) => {
  const [router] = useState(() => createConsoleRouter(history));
  const me = useQuery({ queryKey: ["me"], queryFn: () => api.me() });

  if (me.error) {
    return (
      <main className="content">
        <h1>Job Jockey</h1>
        <ErrorMessage error={me.error} />
        <button type="button" onClick={onLogout}>
          Logout
        </button>
      </main>
    );
  }
  if (!me.data) {
    return (
      <main className="content">
        <Loading />
      </main>
    );
  }
  return (
    <ConsoleContext.Provider value={{ api, me: me.data, onLogout, traceUrl }}>
      <RouterProvider router={router} />
    </ConsoleContext.Provider>
  );
};
