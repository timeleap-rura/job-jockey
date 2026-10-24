import { InvokeCommand } from "@aws-sdk/client-lambda";
import { describe, expect, test, vi } from "vitest";

const planConfig = vi.fn(async () => ({ mode: "plan" }));
const applyConfig = vi.fn(async () => ({ mode: "apply" }));
const configServiceFromEnv = vi.fn(() => ({ env: "local" }));
vi.mock("@job-scheduler/core/config", () => ({ planConfig, applyConfig }));
vi.mock("@job-scheduler/core/aws", () => ({ configServiceFromEnv }));

const { LambdaTransport, LocalTransport } = await import("../src/transport.ts");

const encode = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));
const files = { "envs/dev.yaml": "x" };

describe("LambdaTransport", () => {
  test("invokes the function with the request and returns its result", async () => {
    const send = vi.fn(async (_c: InvokeCommand) => ({ Payload: encode({ ok: true }) }));
    const transport = new LambdaTransport("fn", { send } as never);
    expect(await transport.plan(files)).toEqual({ ok: true });
    await transport.apply(files, { gitSha: "abc", actor: "me" });
    const [first, second] = send.mock.calls.map(([c]) => c);
    expect(first).toBeInstanceOf(InvokeCommand);
    expect(first?.input.FunctionName).toBe("fn");
    const decode = (c: InvokeCommand | undefined) =>
      JSON.parse(new TextDecoder().decode(c?.input.Payload as Uint8Array));
    expect(decode(first)).toEqual({ mode: "plan", files });
    expect(decode(second)).toEqual({ mode: "apply", files, gitSha: "abc", actor: "me" });
  });

  test("turns function errors into exceptions", async () => {
    const failing = (Payload?: Uint8Array) =>
      new LambdaTransport("fn", {
        send: async () => ({ FunctionError: "Unhandled", Payload }),
      } as never);
    await expect(
      failing(encode({ errorMessage: "this function only plans" })).plan(files),
    ).rejects.toThrow("fn failed: this function only plans");
    await expect(failing(encode({ other: 1 })).plan(files)).rejects.toThrow(
      'fn failed: {"other":1}',
    );
    await expect(failing().plan(files)).rejects.toThrow("fn failed: ");
  });

  test("uses a real Lambda client by default", () => {
    expect(new LambdaTransport("fn")).toBeInstanceOf(LambdaTransport);
  });
});

test("LocalTransport runs the config service in-process", async () => {
  const env = { ENV_NAME: "local" };
  const transport = new LocalTransport(env);
  expect(await transport.plan(files)).toEqual({ mode: "plan" });
  expect(await transport.apply(files, { gitSha: "abc", actor: "me" })).toEqual({ mode: "apply" });
  expect(configServiceFromEnv).toHaveBeenCalledWith(env);
  expect(planConfig).toHaveBeenCalledWith({ env: "local" }, files);
  expect(applyConfig).toHaveBeenCalledWith({ env: "local" }, files, { gitSha: "abc", actor: "me" });
});
