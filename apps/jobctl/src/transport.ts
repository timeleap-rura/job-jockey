// How `jobctl diff` / `apply` reach the config service: by invoking the config-plan / config-apply
// Lambda (CI), or in-process against DATABASE_URL and AWS_ENDPOINT_URL (local development).
import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import { configServiceFromEnv } from "@job-scheduler/core/aws";
import {
  applyConfig,
  type ConfigFiles,
  type ConfigResult,
  planConfig,
  type RevisionInfo,
} from "@job-scheduler/core/config";

export interface Transport {
  plan(files: ConfigFiles): Promise<ConfigResult>;
  apply(files: ConfigFiles, info: RevisionInfo): Promise<ConfigResult>;
}

export class LambdaTransport implements Transport {
  private readonly functionName: string;
  private readonly client: Pick<LambdaClient, "send">;

  constructor(functionName: string, client: Pick<LambdaClient, "send"> = new LambdaClient({})) {
    this.functionName = functionName;
    this.client = client;
  }

  plan(files: ConfigFiles) {
    return this.invoke({ mode: "plan", files });
  }

  apply(files: ConfigFiles, info: RevisionInfo) {
    return this.invoke({ mode: "apply", files, ...info });
  }

  private async invoke(payload: object): Promise<ConfigResult> {
    const out = await this.client.send(
      new InvokeCommand({
        FunctionName: this.functionName,
        Payload: new TextEncoder().encode(JSON.stringify(payload)),
      }),
    );
    const body = out.Payload ? new TextDecoder().decode(out.Payload) : "";
    if (out.FunctionError) {
      const error = JSON.parse(body || "{}") as { errorMessage?: string };
      throw new Error(`${this.functionName} failed: ${error.errorMessage ?? body}`);
    }
    return JSON.parse(body) as ConfigResult;
  }
}

export class LocalTransport implements Transport {
  private readonly env: NodeJS.ProcessEnv;

  constructor(env: NodeJS.ProcessEnv) {
    this.env = env;
  }

  plan(files: ConfigFiles) {
    return planConfig(configServiceFromEnv(this.env), files);
  }

  apply(files: ConfigFiles, info: RevisionInfo) {
    return applyConfig(configServiceFromEnv(this.env), files, info);
  }
}
