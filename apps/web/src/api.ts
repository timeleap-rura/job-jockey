import type { TransportOptions } from "@job-jockey/proto";
import type { UserManager } from "oidc-client-ts";

// How the console reaches the API: the same origin, with the signed-in user's access token.
export const createTransport = (userManager: UserManager): TransportOptions => ({
  baseUrl: `${window.location.origin}/api/v1`,
  headers: async (): Promise<Record<string, string>> => {
    const user = await userManager.getUser();
    return user ? { authorization: `Bearer ${user.access_token}` } : {};
  },
});
