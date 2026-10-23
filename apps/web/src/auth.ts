import { UserManager, WebStorageStateStore } from "oidc-client-ts";
import type { RuntimeConfig } from "./config.ts";

export const CALLBACK_PATH = "/auth/callback";

export const createUserManager = (config: RuntimeConfig) =>
  new UserManager({
    authority: config.authority,
    client_id: config.clientId,
    redirect_uri: `${window.location.origin}${CALLBACK_PATH}`,
    post_logout_redirect_uri: window.location.origin,
    response_type: "code",
    scope: "openid email profile",
    userStore: new WebStorageStateStore({ store: window.sessionStorage }),
    automaticSilentRenew: true,
  });

// Cognito does not implement the OIDC end_session_endpoint, so log out via its /logout endpoint.
export const logout = async (userManager: UserManager, config: RuntimeConfig) => {
  await userManager.removeUser();
  const url = new URL("/logout", config.cognitoDomain);
  url.searchParams.set("client_id", config.clientId);
  url.searchParams.set("logout_uri", window.location.origin);
  window.location.assign(url);
};
