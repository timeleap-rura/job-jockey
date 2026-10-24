import { SendMessageBatchCommand, SQSClient } from "@aws-sdk/client-sqs";
import type { EventQueue } from "../../ports/index.ts";

// SQS takes up to 10 messages per batch.
const BATCH = 10;

export class AwsEventQueue implements EventQueue {
  private readonly queueUrl: string;
  private readonly sqs: SQSClient;

  constructor(queueUrl: string, sqs = new SQSClient({})) {
    this.queueUrl = queueUrl;
    this.sqs = sqs;
  }

  async send(messages: unknown[]) {
    for (let i = 0; i < messages.length; i += BATCH) {
      const out = await this.sqs.send(
        new SendMessageBatchCommand({
          QueueUrl: this.queueUrl,
          Entries: messages.slice(i, i + BATCH).map((m, j) => ({
            Id: String(i + j),
            MessageBody: JSON.stringify(m),
          })),
        }),
      );
      if (out.Failed && out.Failed.length > 0) {
        throw new Error(
          `could not queue ${out.Failed.length} message(s): ${out.Failed[0]?.Message}`,
        );
      }
    }
  }
}
