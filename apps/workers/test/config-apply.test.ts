import type { ConfigServiceDeps } from "@job-scheduler/core/config";
import { beforeEach, describe, expect, test, vi } from "vitest";

const planConfig = vi.fn();
const applyConfig = vi.fn();
const configServiceFromEnv = vi.fn();
vi.mock("@job-scheduler/core/config", () => ({ planConfig, applyConfig }));
vi.mock("@job-scheduler/core/aws", () => ({ configServiceFromEnv }));

const deps = { env: "dev" } as ConfigServiceDeps;
const files = { "envs/dev.yaml": "x" };

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  planConfig.mockResolvedValue({ mode: "plan" });
  applyConfig.mockResolvedValue({ mode: "apply" });
  configServiceFromEnv.mockReturnValue(deps);
  delete process.env.CONFIG_APPLY_MODE;
});

const load = () => import("../src/config-apply.ts");

describe("createHandler", () => {
  test("plans and applies", async () => {
    const { createHandler } = await load();
    const handler = createHandler(() => deps, false);
    expect(await handler({ mode: "plan", files })).toEqual({ mode: "plan" });
    expect(planConfig).toHaveBeenCalledWith(deps, files);
    expect(await handler({ mode: "apply", files, gitSha: "abc", actor: "github:me" })).toEqual({
      mode: "apply",
    });
    expect(applyConfig).toHaveBeenCalledWith(deps, files, { gitSha: "abc", actor: "github:me" });
  });

  test("rejects malformed events", async () => {
    const { createHandler } = await load();
    const handler = createHandler(() => deps, false);
    await expect(handler({ mode: "apply", files })).rejects.toThrow(/invalid event[\s\S]*gitSha/);
    await expect(handler({ mode: "destroy", files })).rejects.toThrow("invalid event");
    await expect(handler({ mode: "plan", files: { a: 1 } })).rejects.toThrow("invalid event");
    expect(applyConfig).not.toHaveBeenCalled();
  });

  test("a plan-only function refuses to apply", async () => {
    const { createHandler } = await load();
    const handler = createHandler(() => deps, true);
    await expect(handler({ mode: "apply", files, gitSha: "abc", actor: "x" })).rejects.toThrow(
      "this function only plans",
    );
    expect(applyConfig).not.toHaveBeenCalled();
    expect(await handler({ mode: "plan", files })).toEqual({ mode: "plan" });
  });
});

describe("handler", () => {
  test("builds the dependencies from the environment once", async () => {
    const { handler } = await load();
    await handler({ mode: "plan", files });
    await handler({ mode: "apply", files, gitSha: "abc", actor: "x" });
    expect(configServiceFromEnv).toHaveBeenCalledTimes(1);
    expect(applyConfig).toHaveBeenCalled();
  });

  test("is plan-only when CONFIG_APPLY_MODE=plan", async () => {
    process.env.CONFIG_APPLY_MODE = "plan";
    const { handler } = await load();
    await expect(handler({ mode: "apply", files, gitSha: "abc", actor: "x" })).rejects.toThrow(
      "this function only plans",
    );
  });
});
