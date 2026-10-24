// Loads the Lambda bundles exactly as they are zipped by Terraform and invokes them with events
// shaped like the ones their AWS triggers send. Catches bundling problems (ESM/CJS interop,
// missing files, top-level code failing) that unit tests running on the sources cannot see.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { fromBinary } from "@bufbuild/protobuf";
import { ErrorSchema, PROTOBUF } from "@job-jockey/proto";
import { beforeAll, describe, expect, it } from "vitest";
import { bundles } from "../support/paths.ts";

type Handler = (event: unknown, context?: unknown) => Promise<Record<string, unknown>>;

const load = async (dir: string) => {
  const mod = (await import(pathToFileURL(join(dir, "index.mjs")).href)) as { handler: Handler };
  expect(typeof mod.handler).toBe("function");
  return mod.handler;
};

beforeAll(() => {
  for (const dir of Object.values(bundles)) {
    if (!existsSync(join(dir, "index.mjs"))) throw new Error(`${dir} is missing; run pnpm build`);
  }
  process.env.COGNITO_USER_POOL_ID = "ap-northeast-1_e2eTest00";
  process.env.ROLE_GROUP_MAPPING = JSON.stringify({ operator: ["job-operators"] });
  process.env.DB_CLUSTER_ARN = "arn:aws:rds:ap-northeast-1:000000000000:cluster:e2e";
  process.env.DB_SECRET_ARN = "arn:aws:secretsmanager:ap-northeast-1:000000000000:secret:e2e";
  process.env.DB_NAME = "job_jockey";
});

const albEvent = (path: string, headers: Record<string, string> = {}) => ({
  requestContext: {
    elb: {
      targetGroupArn:
        "arn:aws:elasticloadbalancing:ap-northeast-1:000000000000:targetgroup/api/0123456789abcdef",
    },
  },
  httpMethod: "GET",
  path,
  queryStringParameters: {},
  headers: { host: "internal-api.local", ...headers },
  body: "",
  isBase64Encoded: false,
});

describe("api bundle", () => {
  it("answers ALB health checks", async () => {
    const handler = await load(bundles.api);
    const res = await handler(albEvent("/api/v1/health"));
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(String(res.body))).toEqual({ status: "ok" });
  });

  it("rejects unauthenticated requests without calling Cognito", async () => {
    const handler = await load(bundles.api);
    const res = await handler(albEvent("/api/v1/me"));
    expect(res.statusCode).toBe(401);
  });

  it("rejects malformed tokens", async () => {
    const handler = await load(bundles.api);
    const res = await handler(albEvent("/api/v1/me", { authorization: "Bearer not-a-jwt" }));
    expect(res.statusCode).toBe(401);
  });

  it("answers protobuf through the ALB as base64", async () => {
    const handler = await load(bundles.api);
    const res = await handler(albEvent("/api/v1/me", { accept: PROTOBUF }));
    expect(res).toMatchObject({ statusCode: 401, isBase64Encoded: true });
    const error = fromBinary(ErrorSchema, Buffer.from(String(res.body), "base64"));
    expect(error.message).toBe("missing bearer token");
  });
});

describe("pre-token-generation bundle", () => {
  it("adds roles to the tokens", async () => {
    const handler = await load(bundles.preTokenGeneration);
    const res = await handler({
      version: "2",
      triggerSource: "TokenGeneration_HostedAuth",
      request: { userAttributes: { "custom:groups": "[job-operators, engineering]" } },
      response: {},
    });
    expect(res.response).toEqual({
      claimsAndScopeOverrideDetails: {
        accessTokenGeneration: { claimsToAddOrOverride: { roles: ["operator"] } },
        idTokenGeneration: { claimsToAddOrOverride: { roles: ["operator"] } },
      },
    });
  });
});

describe("migrate bundle", () => {
  it("loads and ships the migrations next to the bundle", async () => {
    await load(bundles.migrate);
    expect(existsSync(join(bundles.migrate, "migrations/meta/_journal.json"))).toBe(true);
  });
});

// Run against a real database and MiniStack in job-runner.test.ts and pipelines.test.ts; here only
// that they load and validate their events before connecting to anything.
describe("runner-steps, orchestrator, pipeline-starter and notifier bundles", () => {
  it("reject events they do not know", async () => {
    const steps = await load(bundles.runnerSteps);
    await expect(steps({ step: "unknown" })).rejects.toThrow("invalid event");
    const orchestrator = await load(bundles.orchestrator);
    await expect(orchestrator({ "detail-type": "Scheduled Event", detail: {} })).rejects.toThrow(
      "invalid event",
    );
    const starter = await load(bundles.pipelineStarter);
    await expect(starter({ trigger: "manual" })).rejects.toThrow("invalid event");
    // A message it cannot read is reported back to SQS, before any secret is read.
    const notifier = await load(bundles.notifier);
    expect(await notifier({ Records: [{ messageId: "m1", body: "not json" }] })).toEqual({
      batchItemFailures: [{ itemIdentifier: "m1" }],
    });
  });
});
