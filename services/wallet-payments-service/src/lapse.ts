import { DAY_MS, SYSTEM } from "./deps";
import type { Deps } from "./deps";
import type { HoldRow } from "./store";

/**
 * Lapsing authorisations (D-165; D-152 amendment, 2026-12-08). Stripe cancels an uncaptured card
 * authorisation about 7 days after it was made: a PIN hold on a saved card (manual capture, D-089)
 * or a payment link authorised on our page (`link_auth`, D-152). order-booking ends an order
 * holding one at 6 days (`HOLD_CANCEL_AFTER_MS`); the wallet is the backstop the owner asked for
 * ("the wallet alerts staff 48h before any lapse"): every such hold still `held` within 48 hours of
 * its lapse is logged at error level for ops, once an hour, and every one past its lapse once a
 * day, from the every-minute cron. A release, or a refund before the charge, after the lapse is
 * recorded as done, and a capture after it refused and logged (src/payments.ts, src/refunds.ts).
 * A booking's PIN hold is left out of all of it: after its lapse the job is charged off-session
 * (D-089 item 3), so nothing is lost when it lapses.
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
/** Holds one run of the lapse alert (or of the daily line) reads, the soonest lapse first. */
export const LAPSE_ALERT_PAGE = 100;
/** The one minute of the day (UTC) when holds past their lapse and still held are told: 13:17. */
export const LAPSED_DAILY_AT_MS = 13 * HOUR + 17 * MINUTE;

/**
 * A hold `capture` can still charge after its authorisation lapsed: a trades booking's PIN hold,
 * charged off-session under the agreement given with the PIN (D-089 item 3; src/payments.ts). Its
 * lapse loses nothing, and a cancelled authorisation says nothing about whether it was charged.
 */
export const chargedOffSessionAfterLapse = (h: Pick<HoldRow, "kind" | "refType">): boolean =>
  h.kind === "card" && h.refType === "booking";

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

/** `a mod b`, never negative. */
const mod = (a: number, b: number) => ((a % b) + b) % b;

/**
 * The every-minute lapse alert, at `at`: the cron's scheduled time (review L1: never the clock once
 * the sweep is done, which can move a run out of its minute). Nothing is stored; each line is
 * rate-limited by time arithmetic alone, so a run missed in its minute skips that line.
 * - Each order PIN hold or link authorisation still held lapsing within LAPSE_ALERT_MS is logged at
 *   error (`hold_lapsing`: the hold id, its kind and the whole hours left, never a user, an amount,
 *   a card or a Stripe id), once an hour: in the first minute of each hour from the moment it came
 *   within 48 hours, the last an hour before the lapse.
 * - Once a day, in the minute LAPSED_DAILY_AT_MS, each one past its lapse and still held is logged
 *   at error (`hold_lapsed_still_held`: the hold id and its kind; review M2).
 * Bounded: at most LAPSE_ALERT_PAGE holds a read, the soonest lapse first; a full page is itself
 * logged at error (`hold_lapsing_page_full` once an hour, `hold_lapsed_page_full` with the daily
 * line), since the holds after it are not read. Returns how many holds `hold_lapsing` told.
 */
export async function alertLapsingHolds(
  deps: Deps,
  correlationId: string,
  at: number,
): Promise<number> {
  const log = deps.logger(correlationId);
  const read = (after: number, until: number) =>
    deps.store.tx(SYSTEM, (tx) =>
      tx.lapsingHolds(new Date(after), new Date(until), AUTH_WINDOW_MS, LAPSE_ALERT_PAGE),
    );
  const holds = await read(at, at + LAPSE_ALERT_MS);
  let told = 0;
  for (const h of holds) {
    const left = lapsesAt(h) - at;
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
  if (holds.length >= LAPSE_ALERT_PAGE && at % HOUR < MINUTE) {
    log.error("authorisation lapsing", { code: "hold_lapsing_page_full", count: holds.length });
  }
  if (mod(at - LAPSED_DAILY_AT_MS, DAY_MS) < MINUTE) {
    const lapsed = await read(0, at);
    for (const h of lapsed) {
      log.error("authorisation lapsed, hold still held", {
        code: "hold_lapsed_still_held",
        holdId: h.id,
        kind: h.kind,
      });
    }
    if (lapsed.length >= LAPSE_ALERT_PAGE) {
      log.error("authorisation lapsed, hold still held", {
        code: "hold_lapsed_page_full",
        count: lapsed.length,
      });
    }
  }
  return told;
}
