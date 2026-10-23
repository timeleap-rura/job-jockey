import { createClient } from "@job-scheduler/api/client";
import type { UserManager } from "oidc-client-ts";

export const createApi = (userManager: UserManager) =>
  createClient(window.location.origin, {
    headers: async (): Promise<Record<string, string>> => {
      const user = await userManager.getUser();
      return user ? { authorization: `Bearer ${user.access_token}` } : {};
    },
  });

export type Api = ReturnType<typeof createApi>;
