import {
  DescribeClustersCommand,
  DescribeTaskDefinitionCommand,
  ECSClient,
} from "@aws-sdk/client-ecs";
import {
  GetFunctionCommand,
  LambdaClient,
  ResourceNotFoundException,
} from "@aws-sdk/client-lambda";
import type { ResourceInspector } from "../../ports/index.ts";

export class AwsResourceInspector implements ResourceInspector {
  private readonly lambda: LambdaClient;
  private readonly ecs: ECSClient;

  constructor(lambda = new LambdaClient({}), ecs = new ECSClient({})) {
    this.lambda = lambda;
    this.ecs = ecs;
  }

  async getTags(arn: string): Promise<Record<string, string> | null> {
    const [, , service, , , resource = ""] = arn.split(":");
    if (service === "lambda") return this.lambdaTags(arn);
    if (service === "ecs" && resource.startsWith("task-definition/"))
      return this.taskDefinitionTags(arn);
    if (service === "ecs" && resource.startsWith("cluster/")) return this.clusterTags(arn);
    throw new Error(`unsupported resource: ${arn}`);
  }

  private async lambdaTags(arn: string) {
    try {
      const fn = await this.lambda.send(new GetFunctionCommand({ FunctionName: arn }));
      return fn.Tags ?? {};
    } catch (e) {
      if (e instanceof ResourceNotFoundException) return null;
      throw e;
    }
  }

  private async taskDefinitionTags(arn: string) {
    try {
      const td = await this.ecs.send(
        new DescribeTaskDefinitionCommand({ taskDefinition: arn, include: ["TAGS"] }),
      );
      if (td.taskDefinition?.status !== "ACTIVE") return null;
      return toRecord(td.tags);
    } catch (e) {
      // ECS reports a missing task definition as a ClientException.
      if (e instanceof Error && e.name === "ClientException") return null;
      throw e;
    }
  }

  private async clusterTags(arn: string) {
    const out = await this.ecs.send(
      new DescribeClustersCommand({ clusters: [arn], include: ["TAGS"] }),
    );
    const cluster = out.clusters?.[0];
    if (cluster?.status !== "ACTIVE") return null;
    return toRecord(cluster.tags);
  }
}

const toRecord = (tags: { key?: string; value?: string }[] | undefined) =>
  Object.fromEntries((tags ?? []).map((t) => [t.key ?? "", t.value ?? ""]));
