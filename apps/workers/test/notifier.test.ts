import type { SQSEvent } from "aws-lambda";
import { beforeEach, expect, test, vi } from "vitest";

const secretStoreFromEnv = vi.fn();
vi.mock("@job-scheduler/core/aws", () => ({ secretStoreFromEnv }));

const message = (destination: string) => ({
  destination,
  secretName: `job-scheduler/slack/${destination}`,
  event: "failure",
  subject: { type: "execution", id: "e1", name: "ingest" },
  slack: { text: `to ${destination}` },
});
const sqsEvent = (...bodies: string[]) =>
  ({ Records: bodies.map((body, i) => ({ messageId: `m${i}`, body })) }) as unknown as SQSEvent;

const secrets = { get: vi.fn(async (name: string) => `https://hooks.example.com/${name}`) };

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  secretStoreFromEnv.mockReturnValue(secrets);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

test("posts each message to its webhook, and reports only the failed ones", async () => {
  const fetch = vi.fn(async (url: string | URL | Request) =>
    String(url).endsWith("/broken") ? new Response("no", { status: 500 }) : new Response("ok"),
  );
  const { createHandler } = await import("../src/notifier.ts");
  const handler = createHandler(() => secrets as never, fetch as typeof globalThis.fetch);
  const result = await handler(
    sqsEvent(
      JSON.stringify(message("alerts")),
      JSON.stringify(message("broken")),
      "not json",
      JSON.stringify(message("alerts")),
    ),
  );
  expect(result).toEqual({
    batchItemFailures: [{ itemIdentifier: "m1" }, { itemIdentifier: "m2" }],
  });
  expect(fetch).toHaveBeenCalledTimes(3);
  // The webhook URL is read once and cached.
  expect(secrets.get).toHaveBeenCalledTimes(2);
  expect(console.error).toHaveBeenCalledWith(expect.stringContaining("answered 500"));
});

test("reads webhook URLs again after a while", async () => {
  vi.useFakeTimers();
  const fetch = vi.fn(async () => new Response("ok"));
  const { createHandler } = await import("../src/notifier.ts");
  const handler = createHandler(() => secrets as never, fetch as typeof globalThis.fetch);
  await handler(sqsEvent(JSON.stringify(message("alerts"))));
  vi.advanceTimersByTime(6 * 60_000);
  await handler(sqsEvent(JSON.stringify(message("alerts"))));
  expect(secrets.get).toHaveBeenCalledTimes(2);
  vi.useRealTimers();
});

test("reads secrets from Secrets Manager once per instance", async () => {
  const { handler } = await import("../src/notifier.ts");
  const fetch = vi.fn(async () => new Response("ok"));
  vi.stubGlobal("fetch", fetch);
  expect(await handler(sqsEvent(JSON.stringify(message("alerts"))))).toEqual({
    batchItemFailures: [],
  });
  await handler(sqsEvent(JSON.stringify(message("team"))));
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(secretStoreFromEnv).toHaveBeenCalledTimes(1);
  vi.unstubAllGlobals();
});
