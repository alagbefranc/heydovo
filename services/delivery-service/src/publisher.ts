import { deliveryServiceEvents, privacyEvents } from "@heydovo/contracts";
import { flushOutbox, postgresOutbox, queueSender } from "@heydovo/sdk";
import type { FlushResult, OutboxStore, QueueLike, SqlDb } from "@heydovo/sdk";

import type { Logger } from "./lib/logger";

/**
 * The outbox publisher (packages/sdk, as messaging-gateway): each event in `delivery.outbox` goes
 * to the inbox queue of every service the contract lists as its consumer (D-057), then its row is
 * deleted. A consumer without a bound queue keeps the event in the outbox (never half-sent).
 * Run after each write and every minute; each run logs the oldest row's age, and warns
 * `outbox_stale` past 15 minutes, as catalogue-quotes-service's, messaging-gateway's and
 * notification-service's do (packages/sdk retries a row for ever, so this is what says it is stuck).
 */

export const STALE_AFTER_MS = 15 * 60 * 1000;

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

/** Publishes, then logs the outcome: info each run, a warning when rows failed or wait too long. */
export async function publishAndReport(
  db: SqlDb,
  bindings: Readonly<Record<string, unknown>>,
  log: Logger,
  store: OutboxStore = postgresOutbox("delivery"),
): Promise<FlushResult> {
  const result = await flushOutbox({ db, store, send: queueSender(routes(bindings)) });
  // What was sent is sent: an age we cannot read is said to be unknown, and fails nothing.
  const oldestMs = await db
    .transaction((tx) => store.oldestPendingAgeMs(tx))
    .catch((error: unknown) => {
      log.warn("outbox_age_unknown", { errorType: (error as Error).name });
      return undefined;
    });
  const fields = {
    sent: result.sent,
    failed: result.failed,
    ...(oldestMs === undefined ? {} : { oldestMs }),
  };
  if ((oldestMs ?? 0) > STALE_AFTER_MS) log.warn("outbox_stale", fields);
  else if (result.failed > 0) log.warn("outbox_publish_failed", fields);
  else log.info("outbox_published", fields);
  return result;
}
