import { DAY_MS, SYSTEM } from "./deps";
import type { Deps } from "./deps";
import type { HoldRow } from "./store";

/**
 * Lapsing authorisations (D-165; D-152 amendment, 2026-12-08). Stripe cancels an uncaptured card
 * authorisation about 7 days after it was made: a PIN hold on a saved card (manual capture, D-089)
 * or a payment link authorised on our page (`link_auth`, D-152). order-booking ends an order
 * holding one at 6 days (`HOLD_CANCEL_AFTER_MS`); the wallet is the backstop the owner asked for
 * ("the wallet alerts staff 48h before any lapse"): every such hold still `held` within 48 hours of
 * its lapse is logged at error level for ops, once an hour, from the every-minute cron. A release
 * after the lapse is recorded as done, and a capture after it refused and logged (src/payments.ts).
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/**
 * A card authorisation lasts about 7 days (Stripe's window for a customer-initiated online card
 * payment): a link authorisation's `capture_before` is its bank authorisation plus this, and a PIN
 * hold, which has none, lapses this long after it was made.
 */
export const AUTH_WINDOW_MS = 7 * DAY_MS;
/** How long before its lapse a hold still held is told to ops (the owner, D-165). */
export const LAPSE_ALERT_MS = 48 * HOUR;
/** Holds one run of the lapse alert reads, the soonest lapse first. */
export const LAPSE_ALERT_PAGE = 100;

/**
 * When a hold's authorisation lapses at the bank (ms). A link authorisation keeps its
 * `capture_before` (its charge's time plus 7 days, set when it was held, D-152), which is used
 * whenever present. A PIN hold has none: its row is written as soon as Stripe answers
 * `requires_capture`, so its `created_at` plus 7 days, seconds after the real lapse (later only when
 * a lost database write was retried: Stripe's key finds the same hold for 24 hours, so at worst a
 * day late).
 */
export const lapsesAt = (h: Pick<HoldRow, "captureBefore" | "createdAt">): number =>
  h.captureBefore?.getTime() ?? h.createdAt.getTime() + AUTH_WINDOW_MS;

/**
 * The every-minute lapse alert. Each hold still held lapsing within LAPSE_ALERT_MS is logged at
 * error (`hold_lapsing`: the hold id, its kind and the whole hours left, never a user, an amount,
 * a card or a Stripe id), once an hour with nothing stored: in the first minute of each hour from
 * the moment it came within 48 hours (a run missed in that minute skips that hour's line), the last
 * an hour before the lapse. Bounded: at most LAPSE_ALERT_PAGE holds a run, the soonest first; a
 * full page is itself logged at error once an hour (`hold_lapsing_page_full`), since the holds
 * after it are not read. Returns how many holds it logged.
 */
export async function alertLapsingHolds(deps: Deps, correlationId: string): Promise<number> {
  const now = deps.now();
  const holds = await deps.store.tx(SYSTEM, (tx) =>
    tx.lapsingHolds(
      new Date(now),
      new Date(now + LAPSE_ALERT_MS),
      AUTH_WINDOW_MS,
      LAPSE_ALERT_PAGE,
    ),
  );
  const log = deps.logger(correlationId);
  let told = 0;
  for (const h of holds) {
    const left = lapsesAt(h) - now;
    if (left <= 0 || left > LAPSE_ALERT_MS) continue;
    if ((LAPSE_ALERT_MS - left) % HOUR >= MINUTE) continue;
    log.error("authorisation lapsing", {
      code: "hold_lapsing",
      holdId: h.id,
      kind: h.kind,
      hoursLeft: Math.ceil(left / HOUR),
    });
    told += 1;
  }
  if (holds.length >= LAPSE_ALERT_PAGE && now % HOUR < MINUTE) {
    log.error("authorisation lapsing", { code: "hold_lapsing_page_full", count: holds.length });
  }
  return told;
}
