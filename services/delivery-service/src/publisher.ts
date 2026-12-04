import { deliveryServiceEvents, privacyEvents } from "@heydovo/contracts";
import { flushOutbox, postgresOutbox, queueSender } from "@heydovo/sdk";
import type { FlushResult, QueueLike, SqlDb } from "@heydovo/sdk";

import type { Logger } from "./lib/logger";

/**
 * The outbox publisher (packages/sdk, as messaging-gateway): each event in `delivery.outbox` goes
 * to the inbox queue of every service the contract lists as its consumer (D-057), then its row is
 * deleted. A consumer without a bound queue keeps the event in the outbox (never half-sent).
 * Run after each write and every minute.
 */

export const INBOX_BINDINGS = {
  "agent-orchestrator": "TO_AGENT_ORCHESTRATOR",
  "order-booking-service": "TO_ORDER_BOOKING",
  "user-service": "TO_USER_SERVICE",
} as const;

const PUBLISHED = { ...deliveryServiceEvents, ...privacyEvents };

/** Each event type this service publishes → the queues of its consumers (from the contracts). */
export function routes(
  bindings: Readonly<Record<string, unknown>>,
): Record<string, readonly QueueLike[]> {
  const out: Record<string, QueueLike[]> = {};
  for (const [type, def] of Object.entries(PUBLISHED)) {
    if (!(def.producers as readonly string[]).includes("delivery-service")) continue;
    const queues = def.consumers.map((consumer) => {
      const name = (INBOX_BINDINGS as Record<string, string | undefined>)[consumer];
      return name === undefined ? undefined : (bindings[name] as QueueLike | undefined);
    });
    const bound = queues.filter((q): q is QueueLike => q !== undefined);
    out[type] = bound.length === queues.length ? bound : [];
  }
  return out;
}

export async function publish(
  db: SqlDb,
  bindings: Readonly<Record<string, unknown>>,
  log: Logger,
): Promise<FlushResult> {
  const result = await flushOutbox({
    db,
    store: postgresOutbox("delivery"),
    send: queueSender(routes(bindings)),
  });
  if (result.failed > 0) log.warn("outbox_publish_failed", { ...result });
  return result;
}
