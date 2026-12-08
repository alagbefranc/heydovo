/**
 * The inbox consumer's rule (D-057): a handled message is acknowledged; one that breaks its
 * contract is retried at once until the queue dead-letters it; a failure is retried later.
 */

type Outcome = "processed" | "duplicate" | "ignored" | "invalid";

export interface InboxMessage {
  body: unknown;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
}

export async function consume(
  handle: (body: unknown) => Promise<Outcome>,
  messages: readonly InboxMessage[],
): Promise<void> {
  for (const message of messages) {
    try {
      const outcome = await handle(message.body);
      if (outcome === "invalid") message.retry({ delaySeconds: 0 });
      else message.ack();
    } catch {
      message.retry();
    }
  }
}
