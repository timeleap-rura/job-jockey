import { useQuery } from "@tanstack/react-query";
import type { Api } from "./api.ts";
import { ApiError } from "./query.ts";

export const App = ({ api, onLogout }: { api: Api; onLogout: () => void }) => {
  const me = useQuery({
    queryKey: ["me"],
    queryFn: async () => {
      const res = await api.api.v1.me.$get();
      if (!res.ok) throw new ApiError(res.status, `GET /me failed: ${res.status}`);
      return res.json();
    },
  });

  return (
    <main style={{ fontFamily: "system-ui, sans-serif", padding: 24 }}>
      <header style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <h1 style={{ margin: 0 }}>Job Scheduler</h1>
        <button type="button" onClick={onLogout}>
          Logout
        </button>
      </header>
      {me.isPending && <p>Loading…</p>}
      {me.isError && <p role="alert">{me.error.message}</p>}
      {me.data && <pre>{JSON.stringify(me.data, null, 2)}</pre>}
    </main>
  );
};
