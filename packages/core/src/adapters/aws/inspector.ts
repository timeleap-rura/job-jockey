import {
  DescribeClustersCommand,
  DescribeTaskDefinitionCommand,
  DescribeTasksCommand,
  DesiredStatus,
  ECSClient,
  paginateListTasks,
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

  async getContainerLogConfig(taskDefinitionArn: string, containerName: string) {
    const td = await this.ecs.send(
      new DescribeTaskDefinitionCommand({ taskDefinition: taskDefinitionArn }),
    );
    const container = td.taskDefinition?.containerDefinitions?.find(
      (c) => c.name === containerName,
    );
    const log = container?.logConfiguration;
    const logGroup = log?.options?.["awslogs-group"];
    const streamPrefix = log?.options?.["awslogs-stream-prefix"];
    if (log?.logDriver !== "awslogs" || !logGroup || !streamPrefix) return null;
    return { logGroup, streamPrefix };
  }

  async getTaskRoles(taskDefinitionArn: string) {
    try {
      const td = await this.ecs.send(
        new DescribeTaskDefinitionCommand({ taskDefinition: taskDefinitionArn }),
      );
      if (td.taskDefinition?.status !== "ACTIVE") return null;
      // AWS leaves out roles that are not set; MiniStack returns "".
      return {
        taskRoleArn: td.taskDefinition.taskRoleArn || null,
        executionRoleArn: td.taskDefinition.executionRoleArn || null,
      };
    } catch (e) {
      if (e instanceof Error && e.name === "ClientException") return null;
      throw e;
    }
  }

  // ListTasks cannot filter by group, so this lists the family's tasks and keeps those in the group.
  async listTasksInGroup(clusterArn: string, taskDefinitionArn: string, group: string) {
    const family = taskDefinitionArn.split("/").pop()?.split(":")[0];
    const arns: string[] = [];
    for (const desiredStatus of [DesiredStatus.RUNNING, DesiredStatus.STOPPED]) {
      const pages = paginateListTasks(
        { client: this.ecs },
        { cluster: clusterArn, family, desiredStatus },
      );
      for await (const page of pages) arns.push(...(page.taskArns ?? []));
    }
    const grouped: string[] = [];
    // DescribeTasks takes up to 100 tasks.
    for (let i = 0; i < arns.length; i += 100) {
      const { tasks = [] } = await this.ecs.send(
        new DescribeTasksCommand({ cluster: clusterArn, tasks: arns.slice(i, i + 100) }),
      );
      for (const t of tasks) if (t.group === group && t.taskArn) grouped.push(t.taskArn);
    }
    return grouped;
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
