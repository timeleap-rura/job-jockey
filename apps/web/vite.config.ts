import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// By default the dev server talks to the local backend started by `pnpm dev`
// (packages/local-stack). Set API_ORIGIN to a deployed console URL to use that environment's
// API and Cognito instead (its user pool must allow http://localhost:5173 as a callback).
const backend = process.env.API_ORIGIN ?? "http://localhost:8787";
const proxy = { target: backend, changeOrigin: true };

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    strictPort: true,
    proxy: { "/api": proxy, "/config.json": proxy, "/__dev": proxy },
  },
});
