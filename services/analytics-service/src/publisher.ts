import { flushOutbox, postgresOutbox, queueSender } from "@heydovo/sdk";
import type { FlushResult, OutboxStore, QueueLike, SqlDb } from "@heydovo/sdk";

import type { Logger } from "./lib/logger";

/**
 * The outbox publisher (packages/sdk, the house pattern; docs/SYSTEM_DESIGN.md point 18). This
 * service publishes one event, its answer to an erasure (`privacy.erasure_completed`, §22), to its
 * one consumer, user-service's inbox. The row holds the person's id, because the answer must name
 * them; it is deleted once sent. One that could not be sent (no queue bound: NO_ROUTE) stays for
 * the next run, and one left for over a day is logged at warn, well inside the 7 days after which
 * user-service opens an `erasure_overdue` item. Runs after a batch that erased someone, and daily.
 */

export const STALE_AFTER_MS = 25 * 60 * 60 * 1000;

export async function publishAndReport(
  db: SqlDb,
  bindings: Readonly<Record<string, unknown>>,
  log: Logger,
  store: OutboxStore = postgresOutbox("analytics"),
): Promise<FlushResult> {
  const inbox = bindings["TO_USER_SERVICE"] as QueueLike | undefined;
  const send = queueSender({
    "privacy.erasure_completed": inbox === undefined ? [] : [inbox],
  });
  const result = await flushOutbox({ db, store, send });
  const oldestMs = await db.transaction((tx) => store.oldestPendingAgeMs(tx));
  const fields = { sent: result.sent, failed: result.failed, oldestMs };
  if (oldestMs !== null && oldestMs > STALE_AFTER_MS) log.warn("outbox_stale", fields);
  else if (result.failed > 0) log.warn("outbox_publish_failed", fields);
  else log.info("outbox_published", fields);
  return result;
}
