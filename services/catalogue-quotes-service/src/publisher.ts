import { catalogueQuotesEvents, privacyEvents } from "@heydovo/contracts";
import { flushOutbox, postgresOutbox, queueSender } from "@heydovo/sdk";
import type { FlushResult, OutboxStore, QueueLike, SqlDb } from "@heydovo/sdk";

import type { Logger } from "./lib/logger";

/**
 * The outbox publisher (packages/sdk, the house pattern, as messaging-gateway's and
 * notification-service's; D-212): each event in `catalogue.outbox` goes to the inbox queue of every
 * service the contract lists as its consumer (D-057), then its row is deleted. A consumer without a
 * bound queue keeps the event in the outbox (NO_ROUTE), never half-sent: its row is backed off, up
 * to five minutes between tries, so it holds up no other event, but it stays until the queue is
 * bound. Every consumer's queue is bound, so none waits like that. analytics-service, `stock.changed`'s
 * only consumer, keeps nothing of it (none of its reports uses it), so one that is never read before
 * the queue's retention ends is no loss. Each run logs the oldest row's age, and warns
 * `outbox_stale` past 15 minutes. Runs after each call that can write an event, after each inbox
 * batch, and every minute.
 */

export const STALE_AFTER_MS = 15 * 60 * 1000;

export const INBOX_BINDINGS = {
  "agent-orchestrator": "TO_AGENT_ORCHESTRATOR",
  "analytics-service": "TO_ANALYTICS",
  "notification-service": "TO_NOTIFICATION",
  "order-booking-service": "TO_ORDER_BOOKING",
  "user-service": "TO_USER_SERVICE",
} as const;

const PUBLISHED = { ...catalogueQuotesEvents, ...privacyEvents };

/** Each event type this service publishes → the queues of its consumers (from the contracts). */
export function routes(
  bindings: Readonly<Record<string, unknown>>,
): Record<string, readonly QueueLike[]> {
  const out: Record<string, QueueLike[]> = {};
  for (const [type, def] of Object.entries(PUBLISHED)) {
    if (!(def.producers as readonly string[]).includes("catalogue-quotes-service")) continue;
    const queues = def.consumers.map((consumer) => {
      const name = (INBOX_BINDINGS as Record<string, string | undefined>)[consumer];
      return name === undefined ? undefined : (bindings[name] as QueueLike | undefined);
    });
    const bound = queues.filter((q): q is QueueLike => q !== undefined);
    out[type] = bound.length === queues.length ? bound : [];
  }
  return out;
}

/** Publishes, then logs the outcome: info each run, a warning when rows failed or wait too long. */
export async function publishAndReport(
  db: SqlDb,
  bindings: Readonly<Record<string, unknown>>,
  log: Logger,
  store: OutboxStore = postgresOutbox("catalogue"),
): Promise<FlushResult> {
  const result = await flushOutbox({ db, store, send: queueSender(routes(bindings)) });
  const oldestAgeMs = await db.transaction((tx) => store.oldestPendingAgeMs(tx));
  const fields = { sent: result.sent, failed: result.failed, oldestMs: oldestAgeMs };
  if (oldestAgeMs !== null && oldestAgeMs > STALE_AFTER_MS) log.warn("outbox_stale", fields);
  else if (result.failed > 0) log.warn("outbox_publish_failed", fields);
  else log.info("outbox_published", fields);
  return result;
}
