import { ALL_EVENTS } from "@heydovo/contracts";
import { flushOutbox, postgresOutbox, queueSender } from "@heydovo/sdk";
import type { FlushResult, OutboxStore, QueueLike, SendEvent, SqlDb } from "@heydovo/sdk";

import type { Logger } from "./lib/logger";

/**
 * The outbox publisher (packages/sdk, the house pattern; docs/SYSTEM_DESIGN.md point 18; the same
 * as messaging-gateway's src/publisher.ts): each event in `notify.outbox` goes to the inbox queue of
 * every service the contract lists as its consumer (D-057), then its row is deleted, so a staff
 * phone, a vendor's text or a live `va:` token in a `message.send` does not outlive its delivery.
 * A row whose send failed keeps its envelope for the next try, with only an error code; a missing
 * queue keeps it too (NO_ROUTE). Each run logs the oldest row's age and warns `outbox_stale` past
 * 15 minutes. Runs after a queue batch that changed something and every minute.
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

/**
 * How long a text stays true: "please answer within 10 min" for 10 minutes, "5 min left" for 5, any
 * other for 30 (src/events.ts, the ready prompt).
 */
function textMaxAgeMs(data: Record<string, unknown>): number {
  const vars = (data["templateVars"] ?? {}) as Record<string, unknown>;
  return Number(vars["acceptMinutes"] ?? vars["minutesLeft"] ?? 30) * 60_000;
}

/**
 * Sends each event, except a text that waited here (a queue that was down) for longer than it stays
 * true: that one is dropped with an error (`dropped`), for messaging-gateway sends whatever it
 * gets. Its row then goes as a sent one's does.
 */
function sender(
  bindings: Readonly<Record<string, unknown>>,
  log: Logger,
  now: () => number,
  dropped: () => void,
): SendEvent {
  const send = queueSender(routes(bindings));
  return async (event) => {
    const ageMs = now() - Date.parse(event.occurredAt);
    if (event.type === "message.send" && ageMs >= textMaxAgeMs(event.data)) {
      log.error("message_too_old", { template: event.data["templateKey"], ageMs });
      dropped();
      return;
    }
    await send(event);
  };
}

/** Publishes, then logs the outcome: info each run, a warning when rows failed or wait too long. */
export async function publishAndReport(
  db: SqlDb,
  bindings: Readonly<Record<string, unknown>>,
  log: Logger,
  store: OutboxStore = postgresOutbox("notify"),
  now: () => number = Date.now,
): Promise<FlushResult & { dropped: number }> {
  let dropped = 0;
  const send = sender(bindings, log, now, () => {
    dropped += 1;
  });
  const flushed = await flushOutbox({ db, store, send });
  const result = { sent: flushed.sent - dropped, dropped, failed: flushed.failed };
  const oldestAgeMs = await db.transaction((tx) => store.oldestPendingAgeMs(tx));
  const fields = { ...result, oldestMs: oldestAgeMs };
  if (oldestAgeMs !== null && oldestAgeMs > STALE_AFTER_MS) log.warn("outbox_stale", fields);
  else if (result.failed > 0) log.warn("outbox_publish_failed", fields);
  else log.info("outbox_published", fields);
  return result;
}
