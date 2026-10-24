// Posts queued notifications to Slack (docs/design.md §2.7): an SQS event source with partial batch
// responses, so only the messages that failed are delivered again.
import { secretStoreFromEnv } from "@job-scheduler/core/aws";
import { deliverNotification, type NotificationMessage } from "@job-scheduler/core/notifications";
import type { SecretStore } from "@job-scheduler/core/ports";
import type { SQSBatchResponse, SQSEvent } from "aws-lambda";

// Webhook URLs rarely change; read each once per Lambda instance, for a while.
const CACHE_MS = 5 * 60_000;

export function createHandler(
  getSecrets: () => SecretStore,
  // Looked up on each call (not when the module loads), so the global can be replaced.
  fetchImpl: typeof fetch = (...args) => fetch(...args),
) {
  const cache = new Map<string, { url: string; until: number }>();
  const webhookUrl = async (secretName: string) => {
    const hit = cache.get(secretName);
    if (hit && hit.until > Date.now()) return hit.url;
    const url = await getSecrets().get(secretName);
    cache.set(secretName, { url, until: Date.now() + CACHE_MS });
    return url;
  };
  return async (event: SQSEvent): Promise<SQSBatchResponse> => {
    const batchItemFailures: SQSBatchResponse["batchItemFailures"] = [];
    for (const record of event.Records) {
      try {
        const message = JSON.parse(record.body) as NotificationMessage;
        await deliverNotification({ webhookUrl, fetch: fetchImpl }, message);
        console.log(
          JSON.stringify({
            message: "notified",
            destination: message.destination,
            event: message.event,
            subject: message.subject,
          }),
        );
      } catch (e) {
        console.error(
          JSON.stringify({
            message: "notification failed",
            messageId: record.messageId,
            error: e instanceof Error ? e.message : String(e),
          }),
        );
        batchItemFailures.push({ itemIdentifier: record.messageId });
      }
    }
    return { batchItemFailures };
  };
}

let secrets: SecretStore | undefined;
export const handler = createHandler(() => (secrets ??= secretStoreFromEnv()));
