import { messagingGatewayEvents, privacyEvents } from "@heydovo/contracts";
import { flushOutbox, postgresOutbox, queueSender } from "@heydovo/sdk";
import type { FlushResult, OutboxStore, QueueLike, SqlDb } from "@heydovo/sdk";

import type { Logger } from "./lib/logger";

/**
 * The outbox publisher (packages/sdk, the house pattern; docs/SYSTEM_DESIGN.md point 18): each
 * event in `messaging.outbox` goes to the inbox queue of every service the contract lists as its
 * consumer (D-057), then its row is deleted, so a vendor's live `va:` token or a masked text does
 * not outlive its delivery (CLAUDE.md, slice 1's "Slice 2 must"). A row whose send failed keeps
 * its envelope for the next try, with only an error code. Run after each commit and every minute.
 * A row kept for a missing queue (NO_ROUTE) holds its envelope, so a live `va:` token can linger
 * only while a consumer's queue is missing; `publishAndReport` counts those and warns
 * `outbox_stale` once the oldest row is over 15 minutes old.
 */

export const STALE_AFTER_MS = 15 * 60 * 1000;

/** The inbox producer bindings in wrangler.jsonc, by consuming service. */
export const INBOX_BINDINGS = {
  "agent-orchestrator": "TO_AGENT_ORCHESTRATOR",
  "analytics-service": "TO_ANALYTICS",
  "auth-security-service": "TO_AUTH_SECURITY",
  "notification-service": "TO_NOTIFICATION",
  "order-booking-service": "TO_ORDER_BOOKING",
  "user-service": "TO_USER_SERVICE",
} as const;

/** Every event this service may publish: its own, and the erasure answer (slice 6, D-119). */
const PUBLISHED = { ...messagingGatewayEvents, ...privacyEvents };

/** Each event type this service publishes → the queues of its consumers (from the contracts). */
export function routes(
  bindings: Readonly<Record<string, unknown>>,
): Record<string, readonly QueueLike[]> {
  const out: Record<string, QueueLike[]> = {};
  for (const [type, def] of Object.entries(PUBLISHED)) {
    if (!def.producers.includes("messaging-gateway")) continue;
    const queues = def.consumers.map((consumer) => {
      const name = (INBOX_BINDINGS as Record<string, string | undefined>)[consumer];
      return name === undefined ? undefined : (bindings[name] as QueueLike | undefined);
    });
    // A consumer without a queue keeps the event in the outbox (NO_ROUTE), never half-sent.
    const bound = queues.filter((q): q is QueueLike => q !== undefined);
    out[type] = bound.length === queues.length ? bound : [];
  }
  return out;
}

export function publish(
  db: SqlDb,
  bindings: Readonly<Record<string, unknown>>,
  store: OutboxStore = postgresOutbox("messaging"),
): Promise<FlushResult> {
  return flushOutbox({ db, store, send: queueSender(routes(bindings)) });
}

/** Publishes, then logs the outcome: info each run, a warning when rows failed or wait too long. */
export async function publishAndReport(
  db: SqlDb,
  bindings: Readonly<Record<string, unknown>>,
  log: Logger,
  store: OutboxStore = postgresOutbox("messaging"),
): Promise<FlushResult> {
  const result = await publish(db, bindings, store);
  const oldestAgeMs = await db.transaction((tx) => store.oldestPendingAgeMs(tx));
  const fields = { sent: result.sent, failed: result.failed, oldestMs: oldestAgeMs };
  if (oldestAgeMs !== null && oldestAgeMs > STALE_AFTER_MS) log.warn("outbox_stale", fields);
  else if (result.failed > 0) log.warn("outbox_publish_failed", fields);
  else log.info("outbox_published", fields);
  return result;
}
