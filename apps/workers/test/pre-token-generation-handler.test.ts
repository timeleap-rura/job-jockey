import type { Context, PreTokenGenerationV2TriggerEvent } from "aws-lambda";
import { beforeEach, describe, expect, it, vi } from "vitest";

const event = (groups?: string) =>
  ({
    version: "2",
    triggerSource: "TokenGeneration_HostedAuth",
    region: "ap-northeast-1",
    userPoolId: "pool",
    userName: "google_alice",
    callerContext: { awsSdkVersion: "x", clientId: "spa" },
    request: {
      userAttributes: groups === undefined ? {} : { "custom:groups": groups },
      groupConfiguration: { groupsToOverride: [], iamRolesToOverride: [] },
      scopes: ["openid"],
    },
    response: { claimsAndScopeOverrideDetails: {} },
  }) as unknown as PreTokenGenerationV2TriggerEvent;

const load = async () => (await import("../src/pre-token-generation.ts")).handler;
// The Lambda context and callback are unused by the handler.
const invoke = async (e: PreTokenGenerationV2TriggerEvent) =>
  (await load())(e, {} as Context, () => {});

describe("pre token generation handler", () => {
  beforeEach(() => {
    vi.resetModules();
    process.env.ROLE_GROUP_MAPPING = JSON.stringify({
      operator: ["job-operators"],
      viewer: ["engineering"],
    });
  });

  it("adds roles to both the access token and the ID token", async () => {
    const res = await invoke(event("[job-operators, engineering]"));
    const roles = ["operator", "viewer"];
    expect(res?.response.claimsAndScopeOverrideDetails).toEqual({
      accessTokenGeneration: { claimsToAddOrOverride: { roles } },
      idTokenGeneration: { claimsToAddOrOverride: { roles } },
    });
  });

  it("issues an empty role list when the user has no groups", async () => {
    const res = await invoke(event());
    expect(res?.response.claimsAndScopeOverrideDetails.accessTokenGeneration).toEqual({
      claimsToAddOrOverride: { roles: [] },
    });
  });

  it("fails when the mapping is not configured", async () => {
    delete process.env.ROLE_GROUP_MAPPING;
    await expect(invoke(event("engineering"))).rejects.toThrow(/ROLE_GROUP_MAPPING/);
  });
});
