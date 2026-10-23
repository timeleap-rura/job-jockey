export const ROLES = ["viewer", "operator"] as const;
export type Role = (typeof ROLES)[number];

export const PERMISSIONS = ["read", "execute"] as const;
export type Permission = (typeof PERMISSIONS)[number];

export const ROLE_PERMISSIONS: Record<Role, readonly Permission[]> = {
  viewer: ["read"],
  operator: ["read", "execute"],
};

// OAuth scopes are "<resource server identifier>/<permission>".
export const RESOURCE_SERVER_IDENTIFIER = "job-scheduler";
export const scopeFor = (permission: Permission) => `${RESOURCE_SERVER_IDENTIFIER}/${permission}`;

export const isRole = (v: string): v is Role => (ROLES as readonly string[]).includes(v);

export const permissionsForRoles = (roles: readonly Role[]): Permission[] => [
  ...new Set(roles.flatMap((r) => ROLE_PERMISSIONS[r])),
];
