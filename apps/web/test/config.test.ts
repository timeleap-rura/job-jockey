import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig, traceUrl } from "../src/config.ts";

afterEach(() => vi.unstubAllGlobals());

describe("traceUrl", () => {
  const config = { authority: "a", clientId: "c", cognitoDomain: "d", identityProvider: null };

  it("fills the trace id into the template", () => {
    expect(traceUrl({ ...config, traceUrlTemplate: "http://j/trace/{traceId}" }, "abc")).toBe(
      "http://j/trace/abc",
    );
  });

  it("gives no link without a template or a trace", () => {
    expect(traceUrl(config, "abc")).toBeNull();
    expect(traceUrl({ ...config, traceUrlTemplate: "http://j/{traceId}" }, "")).toBeNull();
  });
});

describe("loadConfig", () => {
  it("fetches /config.json bypassing the cache", async () => {
    const config = { authority: "a", clientId: "c", cognitoDomain: "d", identityProvider: null };
    const fetch = vi.fn(async () => Response.json(config));
    vi.stubGlobal("fetch", fetch);
    await expect(loadConfig()).resolves.toEqual(config);
    expect(fetch).toHaveBeenCalledWith("/config.json", { cache: "no-store" });
  });

  it("fails loudly when the config is missing", async () => {
    vi.stubGlobal("fetch", async () => new Response("", { status: 404 }));
    await expect(loadConfig()).rejects.toThrow("failed to load /config.json: 404");
  });
});
