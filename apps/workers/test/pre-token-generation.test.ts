import { describe, expect, it } from "vitest";
import { parseGroups, resolveRoles } from "../src/pre-token-generation.ts";

describe("parseGroups", () => {
  it("parses Cognito's multi-valued attribute format", () => {
    expect(parseGroups("[job-operators, engineering]")).toEqual(["job-operators", "engineering"]);
  });
  it("parses a single value", () => {
    expect(parseGroups("engineering")).toEqual(["engineering"]);
  });
  it("handles missing attribute", () => {
    expect(parseGroups(undefined)).toEqual([]);
    expect(parseGroups("[]")).toEqual([]);
  });
});

describe("resolveRoles", () => {
  const mapping = { operator: ["job-operators"], viewer: ["engineering", "job-operators"] };
  it("grants every role whose groups intersect", () => {
    expect(resolveRoles(["job-operators"], mapping)).toEqual(["operator", "viewer"]);
    expect(resolveRoles(["engineering"], mapping)).toEqual(["viewer"]);
  });
  it("grants nothing for unknown groups and ignores unknown roles", () => {
    expect(resolveRoles(["sales"], mapping)).toEqual([]);
    expect(resolveRoles(["x"], { admin: ["x"] } as never)).toEqual([]);
  });
});
