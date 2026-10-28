import type { UserManager } from "oidc-client-ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createUserManager, logout } from "../src/auth.ts";

const config = {
  authority: "https://cognito-idp.ap-northeast-1.amazonaws.com/pool",
  clientId: "spa",
  cognitoDomain: "https://jobs.auth.ap-northeast-1.amazoncognito.com",
  identityProvider: "GoogleWorkspace",
};

afterEach(() => vi.restoreAllMocks());

describe("createUserManager", () => {
  it("uses the authorization code flow with a callback on this origin", () => {
    const { settings } = createUserManager(config);
    expect(settings.authority).toBe(config.authority);
    expect(settings.client_id).toBe("spa");
    expect(settings.response_type).toBe("code");
    expect(settings.redirect_uri).toBe(`${window.location.origin}/auth/callback`);
    expect(settings.post_logout_redirect_uri).toBe(window.location.origin);
  });
});

describe("logout", () => {
  it("clears the session and goes to Cognito's /logout endpoint", async () => {
    const removeUser = vi.fn(async () => {});
    const assign = vi.spyOn(window.location, "assign").mockImplementation(() => {});
    await logout({ removeUser } as unknown as UserManager, config);
    expect(removeUser).toHaveBeenCalledOnce();
    const url = new URL(String(assign.mock.calls[0]?.[0]));
    expect(url.origin + url.pathname).toBe(`${config.cognitoDomain}/logout`);
    expect(url.searchParams.get("client_id")).toBe("spa");
    expect(url.searchParams.get("logout_uri")).toBe(window.location.origin);
  });
});
