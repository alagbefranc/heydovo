import { ALL_EVENTS } from "@heydovo/contracts";
import { flushOutbox, postgresOutbox, queueSender } from "@heydovo/sdk";
import type { FlushResult, OutboxStore, QueueLike, SqlDb } from "@heydovo/sdk";

import type { Logger } from "./lib/logger";

/**
 * The outbox publisher (packages/sdk, the house pattern; docs/SYSTEM_DESIGN.md point 18; the same
 * as messaging-gateway's src/publisher.ts): each event in `notify.outbox` goes to the inbox queue of
 * every service the contract lists as its consumer (D-057), then its row is deleted, so a staff
 * phone, a vendor's text or a live `va:` token in a `message.send` does not outlive its delivery.
 * A row whose send failed keeps its envelope for the next try, with only an error code; a missing
 * queue keeps it too (NO_ROUTE). Each run logs the oldest row's age and warns `outbox_stale` past
 * 15 minutes. Runs after each queue batch and every minute.
 */

export const STALE_AFTER_MS = 15 * 60 * 1000;

/** The inbox producer bindings in wrangler.jsonc, by consuming service. */
export const INBOX_BINDINGS = {
  "messaging-gateway": "TO_MESSAGING_GATEWAY",
  "user-service": "TO_USER_SERVICE",
} as const;

const PRODUCED = ALL_EVENTS.filter((def) =>
  (def.producers as readonly string[]).includes("notification-service"),
);

/** Each event type this service publishes → the queues of its consumers (from the contracts). */
export function routes(
  bindings: Readonly<Record<string, unknown>>,
): Record<string, readonly QueueLike[]> {
  const out: Record<string, QueueLike[]> = {};
  for (const def of PRODUCED) {
    const queues = def.consumers.map((consumer) => {
      const name = (INBOX_BINDINGS as Record<string, string | undefined>)[consumer];
      return name === undefined ? undefined : (bindings[name] as QueueLike | undefined);
    });
    // A consumer without a queue keeps the event in the outbox (NO_ROUTE), never half-sent.
    const bound = queues.filter((q): q is QueueLike => q !== undefined);
    out[def.type] = bound.length === queues.length ? bound : [];
  }
  return out;
}

/** Publishes, then logs the outcome: info each run, a warning when rows failed or wait too long. */
export async function publishAndReport(
  db: SqlDb,
  bindings: Readonly<Record<string, unknown>>,
  log: Logger,
  store: OutboxStore = postgresOutbox("notify"),
): Promise<FlushResult> {
  const result = await flushOutbox({ db, store, send: queueSender(routes(bindings)) });
  const oldestAgeMs = await db.transaction((tx) => store.oldestPendingAgeMs(tx));
  const fields = { sent: result.sent, failed: result.failed, oldestMs: oldestAgeMs };
  if (oldestAgeMs !== null && oldestAgeMs > STALE_AFTER_MS) log.warn("outbox_stale", fields);
  else if (result.failed > 0) log.warn("outbox_publish_failed", fields);
  else log.info("outbox_published", fields);
  return result;
}
