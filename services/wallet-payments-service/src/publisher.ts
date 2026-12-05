import { privacyEvents, walletPaymentsEvents } from "@heydovo/contracts";
import { flushOutbox, postgresOutbox, queueSender } from "@heydovo/sdk";
import type { FlushResult, OutboxStore, QueueLike, SqlDb } from "@heydovo/sdk";

import type { Logger } from "./lib/logger";

/**
 * The outbox publisher (packages/sdk, as delivery-service and order-booking-service): each event in
 * `wallet.outbox` goes to every consumer the contract lists, then its row is deleted. The events
 * only this service publishes (payment.*, hold.*, refund.*, payout.*, payout_account.*,
 * chargeback.*, wallet.*) travel in each receiver's private lane `<receiver>-from-wallet`, never an
 * ordinary inbox (D-058); `privacy.erasure_completed`, shared with other producers, goes to
 * user-service's inbox. A consumer without a bound queue keeps the event in the outbox (never
 * half-sent). Run after each write and every minute; a run takes batches of 50 until the outbox
 * has no more due rows, at most `MAX_BATCHES` (the rest wait for the next run).
 */

const BATCH = 50;
const MAX_BATCHES = 20;

/** The private lanes (infra/terraform/modules/platform/private-lanes.json), by receiver. */
export const LANE_BINDINGS = {
  "admin-service": "LANE_ADMIN",
  "agent-orchestrator": "LANE_AGENT_ORCHESTRATOR",
  "analytics-service": "LANE_ANALYTICS",
  "notification-service": "LANE_NOTIFICATION",
  "order-booking-service": "LANE_ORDER_BOOKING",
  "reviews-disputes-service": "LANE_REVIEWS_DISPUTES",
  "user-service": "LANE_USER_SERVICE",
} as const;

/** Ordinary inboxes, only for events other services publish too. */
export const INBOX_BINDINGS = {
  "user-service": "TO_USER_SERVICE",
} as const;

const PUBLISHED = { ...walletPaymentsEvents, ...privacyEvents };

/** Each event type this service publishes → the queues of its consumers (from the contracts). */
export function routes(
  bindings: Readonly<Record<string, unknown>>,
): Record<string, readonly QueueLike[]> {
  const out: Record<string, QueueLike[]> = {};
  for (const [type, def] of Object.entries(PUBLISHED)) {
    const producers = def.producers as readonly string[];
    if (!producers.includes("wallet-payments-service")) continue;
    // The wallet alone publishes it: its lanes only (D-058).
    const table: Record<string, string | undefined> =
      producers.length === 1 ? LANE_BINDINGS : INBOX_BINDINGS;
    const queues = def.consumers.map((consumer) => {
      const name = table[consumer];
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
  store: OutboxStore = postgresOutbox("wallet"),
): Promise<FlushResult> {
  const send = queueSender(routes(bindings));
  const result: FlushResult = { sent: 0, failed: 0 };
  for (let batch = 0; batch < MAX_BATCHES; batch++) {
    const one = await flushOutbox({ db, store, send, limit: BATCH });
    result.sent += one.sent;
    result.failed += one.failed;
    if (one.sent + one.failed < BATCH) break;
  }
  if (result.failed > 0) log.warn("outbox_publish_failed", { ...result });
  return result;
}
