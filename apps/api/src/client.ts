import { hc } from "hono/client";
import type { AppType } from "./app.ts";

export type { AppType };
export const createClient = (baseUrl: string, init?: Parameters<typeof hc>[1]) =>
  hc<AppType>(baseUrl, init);
