import {
  DescribeExecutionCommand,
  ExecutionDoesNotExist,
  SFNClient,
  StartExecutionCommand,
  StopExecutionCommand,
} from "@aws-sdk/client-sfn";
import type { WorkflowEngine, WorkflowExecution } from "../../ports/index.ts";

export class AwsWorkflowEngine implements WorkflowEngine {
  private readonly stateMachineArn: string;
  private readonly sfn: SFNClient;

  constructor(stateMachineArn: string, sfn = new SFNClient({})) {
    this.stateMachineArn = stateMachineArn;
    this.sfn = sfn;
  }

  executionArnFor(name: string) {
    return `${this.stateMachineArn.replace(":stateMachine:", ":execution:")}:${name}`;
  }

  async start(name: string, input: unknown) {
    const out = await this.sfn.send(
      new StartExecutionCommand({
        stateMachineArn: this.stateMachineArn,
        name,
        input: JSON.stringify(input),
      }),
    );
    return out.executionArn ?? this.executionArnFor(name);
  }

  async stop(executionArn: string, cause: string) {
    await this.sfn.send(new StopExecutionCommand({ executionArn, cause }));
  }

  async describe(executionArn: string): Promise<WorkflowExecution | null> {
    try {
      const out = await this.sfn.send(new DescribeExecutionCommand({ executionArn }));
      return {
        executionArn,
        status: out.status as WorkflowExecution["status"],
        input: out.input ?? null,
        startDate: out.startDate ?? new Date(0),
        stopDate: out.stopDate ?? null,
        error: out.error ?? null,
        cause: out.cause ?? null,
      };
    } catch (e) {
      if (e instanceof ExecutionDoesNotExist) return null;
      throw e;
    }
  }
}
