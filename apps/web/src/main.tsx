import { QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createTransport } from "./api.ts";
import { App } from "./App.tsx";
import "./styles.css";
import { CALLBACK_PATH, createUserManager, logout } from "./auth.ts";
import { loadConfig, traceUrl } from "./config.ts";
import { createConsoleApi } from "./data.ts";
import { createQueryClient } from "./query.ts";

const boot = async () => {
  const config = await loadConfig();
  const userManager = createUserManager(config);

  const signIn = () =>
    userManager.signinRedirect({
      state: window.location.pathname + window.location.search,
      ...(config.identityProvider
        ? { extraQueryParams: { identity_provider: config.identityProvider } }
        : {}),
    });

  if (window.location.pathname === CALLBACK_PATH) {
    const user = await userManager.signinRedirectCallback();
    const returnTo = typeof user.state === "string" ? user.state : "/";
    window.history.replaceState(null, "", returnTo);
  }

  const user = await userManager.getUser();
  if (!user || user.expired) {
    await signIn();
    return;
  }

  const queryClient = createQueryClient({
    onUnauthorized: () => {
      void userManager.removeUser().then(signIn);
    },
  });

  const root = document.getElementById("root");
  if (!root) throw new Error("#root not found");
  createRoot(root).render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <App
          api={createConsoleApi(createTransport(userManager))}
          onLogout={() => void logout(userManager, config)}
          traceUrl={(traceId) => traceUrl(config, traceId)}
        />
      </QueryClientProvider>
    </StrictMode>,
  );
};

void boot();
