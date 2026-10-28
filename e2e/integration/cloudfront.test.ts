// The way /api/* reaches the API's function URL, as the local stack reproduces it with the viewer
// request function Terraform deploys (infra/modules/frontend/api-request.js).
import { createHash } from "node:crypto";
import { throughCloudFront } from "@job-jockey/local-stack";
import { describe, expect, it } from "vitest";

const URL = "http://console.local/api/v1/jobs/nightly/runs";

// Answers with what the function URL received.
const origin = throughCloudFront(async (request) =>
  Response.json({
    headers: Object.fromEntries(request.headers),
    body: await request.text(),
  }),
);

const received = async (res: Response) =>
  (await res.json()) as { headers: Record<string, string>; body: string };

describe("CloudFront in front of the API", () => {
  it("moves the bearer token aside for the origin access control's signature", async () => {
    const res = await origin(new Request(URL, { headers: { authorization: "Bearer t" } }));
    const { headers } = await received(res);
    expect(headers["x-forwarded-authorization"]).toBe("Bearer t");
    expect(headers.authorization).toMatch(/^AWS4-HMAC-SHA256 /);
  });

  it("drops a forwarded token the caller set itself", async () => {
    const res = await origin(
      new Request(URL, { headers: { "x-forwarded-authorization": "Bearer forged" } }),
    );
    expect((await received(res)).headers).not.toHaveProperty("x-forwarded-authorization");
  });

  it("passes bodies whose hash the caller sent", async () => {
    const body = '{"input":{"date":"2026-10-28"}}';
    const res = await origin(
      new Request(URL, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-amz-content-sha256": createHash("sha256").update(body).digest("hex"),
        },
        body,
      }),
    );
    expect(res.status).toBe(200);
    expect((await received(res)).body).toBe(body);
  });

  it("refuses bodies without their hash, or with another one", async () => {
    const post = (headers: Record<string, string>) =>
      origin(new Request(URL, { method: "POST", headers, body: "{}" }));
    expect((await post({})).status).toBe(403);
    expect((await post({ "x-amz-content-sha256": "0".repeat(64) })).status).toBe(403);
  });
});
