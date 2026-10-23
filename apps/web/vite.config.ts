import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  server: {
    // Point at a deployed environment's CloudFront URL to develop against a real API.
    proxy: process.env.API_ORIGIN
      ? { "/api": { target: process.env.API_ORIGIN, changeOrigin: true } }
      : undefined,
  },
});
