import { isRole, type Role } from "@job-scheduler/core";
import type { PreTokenGenerationV2TriggerHandler } from "aws-lambda";

// Maps Google Workspace group names (sent as the SAML group membership attribute and stored in
// custom:groups) to roles, e.g. {"operator": ["job-operators"], "viewer": ["engineering"]}.
export type RoleGroupMapping = Partial<Record<Role, string[]>>;

export const parseGroups = (raw: string | undefined): string[] => {
  if (!raw) return [];
  // Cognito stores multi-valued SAML attributes as "[a, b]".
  const body = raw.trim().replace(/^\[/, "").replace(/\]$/, "");
  return body
    .split(",")
    .map((g) => g.trim())
    .filter(Boolean);
};

export const resolveRoles = (groups: string[], mapping: RoleGroupMapping): Role[] =>
  Object.entries(mapping)
    .filter(([role, mapped]) => isRole(role) && mapped?.some((g) => groups.includes(g)))
    .map(([role]) => role as Role);

const loadMapping = (): RoleGroupMapping => {
  const raw = process.env.ROLE_GROUP_MAPPING;
  if (!raw) throw new Error("ROLE_GROUP_MAPPING must be set");
  return JSON.parse(raw) as RoleGroupMapping;
};

let mapping: RoleGroupMapping | undefined;

export const handler: PreTokenGenerationV2TriggerHandler = async (event) => {
  mapping ??= loadMapping();
  const roles = resolveRoles(parseGroups(event.request.userAttributes["custom:groups"]), mapping);
  // V2 claims accept JSON arrays, but @types/aws-lambda declares the values as strings.
  const claims = { roles } as unknown as Record<string, string>;
  event.response = {
    claimsAndScopeOverrideDetails: {
      accessTokenGeneration: { claimsToAddOrOverride: claims },
      idTokenGeneration: { claimsToAddOrOverride: claims },
    },
  };
  return event;
};
