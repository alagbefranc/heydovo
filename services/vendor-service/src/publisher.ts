import { vendorServiceEvents } from "@heydovo/contracts";
import { flushOutbox, postgresOutbox, queueSender } from "@heydovo/sdk";
import type { FlushResult, QueueLike, SqlDb } from "@heydovo/sdk";

import type { Logger } from "./lib/logger";

/**
 * The outbox publisher (packages/sdk, the house pattern, as delivery-service's; D-057, D-197):
 * each event in `vendors.outbox` goes to the inbox queue of every service the contract lists as
 * its consumer, then its row is deleted. A consumer without a bound queue keeps the event in the
 * outbox (NO_ROUTE), never half-sent. auth-security takes them only on vendor-service's private
 * lane (`-from-vendor`, D-197 item 5), which only this service may send to. Runs after each
 * portal, admin or agent call, after each inbox batch, and every minute.
 */

export const INBOX_BINDINGS = {
  "admin-service": "TO_ADMIN",
  "analytics-service": "TO_ANALYTICS",
  "auth-security-service": "LANE_AUTH_SECURITY",
  "catalogue-quotes-service": "TO_CATALOGUE",
  "notification-service": "TO_NOTIFICATION",
  "order-booking-service": "TO_ORDER_BOOKING",
} as const;

/** Each event type this service publishes → the queues of its consumers (from the contracts). */
export function routes(
  bindings: Readonly<Record<string, unknown>>,
): Record<string, readonly QueueLike[]> {
  const out: Record<string, QueueLike[]> = {};
  for (const [type, def] of Object.entries(vendorServiceEvents)) {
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
    store: postgresOutbox("vendors"),
    send: queueSender(routes(bindings)),
  });
  if (result.failed > 0) log.warn("outbox_publish_failed", { ...result });
  return result;
}
