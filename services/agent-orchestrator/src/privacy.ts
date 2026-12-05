import { privacyEvents, userServiceEvents } from "@heydovo/contracts";
import { parseEvent, postgresProcessed, processOnce, writeEvent } from "@heydovo/sdk";
import type { SqlDb } from "@heydovo/sdk";

import { conversationsOf, eraseUser, retain } from "./db";
import type { Logger } from "./lib/logger";
import { outbox } from "./publisher";
import { RETAIN_MS } from "./state";

/**
 * Erasure and retention (docs/ALGORITHMS.md §22: agent-orchestrator erases "Durable Object state,
 * summaries and agent logs for that user" and keeps nothing).
 * - `user.closed`: each of the user's conversations is erased in its Durable Object first, then its
 *   logs, routes and row, and `privacy.erasure_completed` is written in the same transaction, once
 *   per event (agent.processed_events). A Durable Object that cannot be reached fails the
 *   transaction, so the event is retried and nothing is answered early.
 * - Only conversations whose user is known are found (agent.conversations.user_id, set once
 *   user-service answered for the number); the rest age out with retention.
 * - Daily: logs, routes and conversations over 12 months old; consumer dedupe records over 30 days.
 * Logs carry counts only, never a user id.
 */

const CLOSED = userServiceEvents["user.closed"];
const ERASED = privacyEvents["privacy.erasure_completed"];
const processed = postgresProcessed("agent");
const DEDUPE_MS = 30 * 24 * 60 * 60 * 1000;

export type EraseDo = (doKey: string) => Promise<void>;

export async function handleClosed(
  db: SqlDb,
  body: unknown,
  eraseDo: EraseDo,
  log: Logger,
): Promise<"ack" | "invalid"> {
  const parsed = parseEvent(CLOSED, body);
  if (!parsed.ok) {
    log.error("erasure_invalid", { fields: parsed.fields });
    return "invalid";
  }
  const event = parsed.event;
  const outcome = await processOnce(db, processed, event.id, async (tx) => {
    const keys = await conversationsOf(tx, event.data.userId);
    for (const key of keys) await eraseDo(key);
    const counts = await eraseUser(tx, event.data.userId);
    await writeEvent(tx, outbox, ERASED, {
      data: { userId: event.data.userId, service: "agent-orchestrator" },
      actor: { kind: "system" },
      correlationId: event.correlationId,
      idempotencyKey: `${event.id}:erased`,
    });
    log.info("erased", counts);
  });
  if (outcome === "duplicate") log.info("erasure_duplicate");
  return "ack";
}

export async function runRetention(db: SqlDb, now: number, log: Logger): Promise<void> {
  const counts = await db.transaction(async (tx) => {
    const out = await retain(tx, new Date(now - RETAIN_MS));
    const pruned = await processed.prune(tx, DEDUPE_MS);
    return { ...out, pruned };
  });
  log.info("retention", counts);
}
