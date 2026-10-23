import { describe, expect, it } from "vitest";
import { isRole, permissionsForRoles, scopeFor } from "../src/auth.ts";

describe("auth model", () => {
  it("recognizes only known roles", () => {
    expect(isRole("viewer")).toBe(true);
    expect(isRole("operator")).toBe(true);
    expect(isRole("admin")).toBe(false);
    expect(isRole("")).toBe(false);
  });

  it("derives permissions from roles without duplicates", () => {
    expect(permissionsForRoles([])).toEqual([]);
    expect(permissionsForRoles(["viewer"])).toEqual(["read"]);
    expect(permissionsForRoles(["viewer", "operator"])).toEqual(["read", "execute"]);
  });

  it("builds resource server scopes", () => {
    expect(scopeFor("execute")).toBe("job-scheduler/execute");
  });
});
