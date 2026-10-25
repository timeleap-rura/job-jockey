// MiniStack (the AWS emulator of the local environment, docs/design.md §2.9) for integration tests,
// with infra/envs/local applied to it by Terraform exactly as `pnpm dev` does.
import { execFile } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  GenericContainer,
  type StartedNetwork,
  type StartedTestContainer,
  Wait,
} from "testcontainers";
import { repoRoot } from "./paths.ts";

const run = promisify(execFile);

// Same image as compose.yaml.
export const MINISTACK_IMAGE = "ministackorg/ministack:1.5.32";
export const REGION = "ap-northeast-1";
export const ACCOUNT_ID = "000000000000";

// With a network, the Lambdas MiniStack runs can reach the other containers on it.
export async function startMiniStack(network?: StartedNetwork): Promise<{
  container: StartedTestContainer;
  endpoint: string;
}> {
  let image = new GenericContainer(MINISTACK_IMAGE)
    .withExposedPorts(4566)
    // As in compose.yaml: Lambdas inside MiniStack (the notifier) reach servers on the host.
    .withExtraHosts([{ host: "host.docker.internal", ipAddress: "host-gateway" }])
    .withWaitStrategy(Wait.forHttp("/_ministack/health", 4566));
  if (network) image = image.withNetwork(network);
  const container = await image.start();
  return { container, endpoint: `http://${container.getHost()}:${container.getMappedPort(4566)}` };
}

// Credentials and endpoint for AWS SDK clients talking to MiniStack.
export const awsEnv = (endpoint: string) => ({
  AWS_REGION: REGION,
  AWS_ENDPOINT_URL: endpoint,
  AWS_ACCESS_KEY_ID: "test",
  AWS_SECRET_ACCESS_KEY: "test",
});

export const clientConfig = (endpoint: string) => ({
  region: REGION,
  endpoint,
  credentials: { accessKeyId: "test", secretAccessKey: "test" },
});

const localRoot = join(repoRoot, "infra/envs/local");

// Applies infra/envs/local to the given MiniStack with a throwaway state file (so the developer's
// local state is untouched) and returns its `environment` output. `databaseUrl` is the database as
// the Lambdas inside MiniStack reach it, and `otlpEndpoint` where they send spans (none when empty).
export async function applyLocalInfra(
  endpoint: string,
  databaseUrl?: string,
  otlpEndpoint = "",
): Promise<Record<string, string>> {
  const state = join(await mkdtemp(join(tmpdir(), "e2e-tfstate-")), "terraform.tfstate");
  const tf = (...args: string[]) =>
    run("terraform", [`-chdir=${localRoot}`, ...args], { maxBuffer: 16 * 1024 * 1024 });
  await tf("init", "-input=false");
  await tf(
    "apply",
    "-auto-approve",
    "-input=false",
    `-state=${state}`,
    `-var=endpoint=${endpoint}`,
    `-var=otlp_endpoint=${otlpEndpoint}`,
    ...(databaseUrl ? [`-var=database_url=${databaseUrl}`] : []),
  );
  const { stdout } = await tf("output", `-state=${state}`, "-json", "environment");
  return JSON.parse(stdout) as Record<string, string>;
}
