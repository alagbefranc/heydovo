import { orderBookingEvents, privacyEvents } from "@heydovo/contracts";
import { flushOutbox, postgresOutbox, queueSender } from "@heydovo/sdk";
import type { FlushResult, QueueLike, SqlDb } from "@heydovo/sdk";

import type { Logger } from "./lib/logger";

/**
 * The outbox publisher (packages/sdk, as delivery-service): each event in `orders.outbox` goes to
 * the inbox queue of every service the contract lists as its consumer (D-057), then its row is
 * deleted. A consumer without a bound queue keeps the event in the outbox (never half-sent).
 * Run after each write and every minute; a run takes batches of 50 until the outbox has no more
 * due rows, at most `MAX_BATCHES` (the rest wait for the next run).
 */

const BATCH = 50;
const MAX_BATCHES = 20;

export const INBOX_BINDINGS = {
  "admin-service": "TO_ADMIN",
  "agent-orchestrator": "TO_AGENT_ORCHESTRATOR",
  "analytics-service": "TO_ANALYTICS",
  "auth-security-service": "TO_AUTH_SECURITY",
  "notification-service": "TO_NOTIFICATION",
  "reviews-disputes-service": "TO_REVIEWS_DISPUTES",
  "user-service": "TO_USER_SERVICE",
  "vendor-service": "TO_VENDOR_SERVICE",
} as const;

type EventDefs = Readonly<
  Record<string, { producers: readonly string[]; consumers: readonly string[] }>
>;

const PUBLISHED: EventDefs = { ...orderBookingEvents, ...privacyEvents };

/**
 * Each event type this service publishes → the queues of its consumers (from the contracts; the
 * event table is a parameter only so tests can name a consumer no contract names yet).
 */
export function routes(
  bindings: Readonly<Record<string, unknown>>,
  events: EventDefs = PUBLISHED,
): Record<string, readonly QueueLike[]> {
  const out: Record<string, QueueLike[]> = {};
  for (const [type, def] of Object.entries(events)) {
    if (!def.producers.includes("order-booking-service")) continue;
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
  const send = queueSender(routes(bindings));
  const result: FlushResult = { sent: 0, failed: 0 };
  for (let batch = 0; batch < MAX_BATCHES; batch++) {
    const one = await flushOutbox({ db, store: postgresOutbox("orders"), send, limit: BATCH });
    result.sent += one.sent;
    result.failed += one.failed;
    if (one.sent + one.failed < BATCH) break;
  }
  if (result.failed > 0) log.warn("outbox_publish_failed", { ...result });
  return result;
}
