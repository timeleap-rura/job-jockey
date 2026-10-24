import { LOCAL_IDP_PORT } from "@job-scheduler/local-stack";

export {
  type LocalUser as TestUser,
  M2M_CLIENT_ID,
  SPA_CLIENT_ID,
} from "@job-scheduler/local-stack";

// E2E_TARGET=dev runs the browser suite against the local development environment (`pnpm dev`:
// Vite + local-stack) instead of the built console served by support/stack.ts. The default target
// uses different ports so it can run alongside `pnpm dev`.
export const TARGET = process.env.E2E_TARGET === "dev" ? "dev" : "built";

export const CONSOLE_PORT = TARGET === "dev" ? 5173 : 4173;
export const IDP_PORT = TARGET === "dev" ? LOCAL_IDP_PORT : 4175;
export const CONSOLE_URL = `http://localhost:${CONSOLE_PORT}`;
export const IDP_URL = `http://localhost:${IDP_PORT}`;
