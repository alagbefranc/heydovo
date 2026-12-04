import type { Logger } from "./lib/logger";
import { deletePhotos } from "./privacy";
import type { MediaDeleter } from "./privacy";
import type { Store } from "./store";

/**
 * The daily retention job (docs/ALGORITHMS.md §22), from the minute cron. Due when its last full
 * run (`messaging-gateway:last_retention` in OPS_KV, as the drift check's `last_full_compare`) is
 * missing or more than 24 hours old.
 * - Conversations are kept 12 months from the message: inbound messages received before then
 *   (their photos in R2 first, every key a message can have, then the rows; never one whose photos
 *   are still being copied), outbound messages created before then in a final status (never one
 *   `sending` or `sent`), and contact_channels rows whose last inbound message is that old.
 * - relay_usage is only a per-day budget counter (a keyed hash per number per day): kept 30 days
 *   (D-120; §22 names no period for it).
 * - Never opt_outs (STOP must keep working), relay_spend or relay_flags (no personal data).
 * - Bounded: inbound in at most 4 batches of 100 (one R2 call of 1000 keys each), the others at
 *   most 1000 rows each, every batch its own short transaction. When a bound is reached the run is
 *   not marked done, so the next minute's run carries on until all is deleted.
 * Logs counts only: never a number, a text or a key.
 */

export const RETENTION_KEY = "messaging-gateway:last_retention";
const DAY_MS = 86_400_000;
export const INBOUND_BATCH = 100;
export const INBOUND_BATCHES = 4;
export const ROW_LIMIT = 1000;
const RELAY_USAGE_DAYS = 30;
const FINAL_MONTHS = 12;

export interface RetentionDeps {
  store: Store;
  media: MediaDeleter;
  /** OPS_KV. */
  state: {
    get(key: string): Promise<string | null>;
    put(key: string, value: string): Promise<void>;
  };
  now: () => number;
  log: Logger;
}

/** Messages before this are past the 12 months (same day and time, 12 calendar months back, UTC). */
export function conversationCutoff(now: number): Date {
  const cutoff = new Date(now);
  cutoff.setUTCMonth(cutoff.getUTCMonth() - FINAL_MONTHS);
  return cutoff;
}

/** relay_usage days before this (YYYY-MM-DD) are deleted. */
export function relayUsageCutoff(now: number): string {
  return new Date(now - RELAY_USAGE_DAYS * DAY_MS).toISOString().slice(0, 10);
}

export async function runRetention(deps: RetentionDeps): Promise<"not_due" | "done" | "more"> {
  const now = deps.now();
  const last = Date.parse((await deps.state.get(RETENTION_KEY)) ?? "");
  if (Number.isFinite(last) && now - last <= DAY_MS) return "not_due";

  const before = conversationCutoff(now);
  // The tables without photos first, so a failing R2 holds back only the inbound messages.
  const outbound = await deps.store.tx((tx) => tx.deleteOldOutbound(before, ROW_LIMIT));
  const contacts = await deps.store.tx((tx) => tx.deleteOldContacts(before, ROW_LIMIT));
  const relayUsage = await deps.store.tx((tx) =>
    tx.deleteOldRelayUsage(relayUsageCutoff(now), ROW_LIMIT),
  );
  let more = outbound === ROW_LIMIT || contacts === ROW_LIMIT || relayUsage === ROW_LIMIT;
  let inbound = 0;
  let full = false;
  for (let batch = 0; batch < INBOUND_BATCHES; batch += 1) {
    const ids = await deps.store.tx((tx) => tx.oldInbound(before, INBOUND_BATCH));
    if (ids.length === 0) break;
    await deletePhotos(deps.media, ids);
    inbound += await deps.store.tx((tx) => tx.deleteInbound(ids, before));
    full = ids.length === INBOUND_BATCH;
  }
  more ||= full;

  if (!more) await deps.state.put(RETENTION_KEY, new Date(now).toISOString());
  deps.log.info("retention", { inbound, outbound, contacts, relayUsage, more });
  return more ? "more" : "done";
}
