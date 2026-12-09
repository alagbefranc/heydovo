import type { Locale } from "@heydovo/contracts";

/**
 * The booking pages' rules (D-166 items 17, 18; D-169; D-184), kept out of React so CI runs them
 * (test/booking.test.ts): what the final-price page may offer, what an answer leads to, and the
 * amount a late cancel keeps.
 */

export type FinalPriceView =
  "review" | "replaced" | "answered_approved" | "answered_declined" | "not_approvable";

/**
 * What the final-price page shows (golden rule 8): Approve and Decline only for the pending price
 * the link is bound to (its summary hash, D-169 M2). A link for an older price says it was
 * replaced; an answered price says how. A price that needs the PIN is never approved here: bookings
 * are paid by link only (D-184 item 2), and the page has no saved card id to name (a guard).
 */
export function finalPriceView(
  quote: {
    state: string;
    summaryHash: string;
    extraCents: number;
    needsPin: boolean;
    approvedCents: number;
    totals: { totalCents: number };
  },
  link: { summaryHash?: string | undefined; amountCents?: number | undefined },
): FinalPriceView {
  if (link.summaryHash === undefined) return "not_approvable";
  if (link.summaryHash !== quote.summaryHash) return "replaced";
  if (quote.state === "approved") return "answered_approved";
  if (quote.state === "declined") return "answered_declined";
  if (quote.state !== "pending" || quote.needsPin) return "not_approvable";
  // The price shown is what is charged: the approved amount plus the difference, never less
  // (order-booking refuses a lower price and would capture the approved amount; review M2).
  if (quote.totals.totalCents !== quote.approvedCents + quote.extraCents) return "not_approvable";
  // A link's amount, when it carries one, is exactly the difference (D-169 M1).
  if (link.amountCents !== undefined && link.amountCents !== quote.extraCents)
    return "not_approvable";
  return "review";
}

export type FinalPriceOutcome =
  "approved" | "pay_difference" | "declined_revisable" | "declined_final";

/** What the page says once the answer is in (answerFinalQuote's `next`; D-166 items 4, 21). */
export function finalPriceOutcome(
  answer: "approve" | "decline",
  next: "none" | "pay_link_texted",
  revision: 1 | 2,
): FinalPriceOutcome {
  if (answer === "approve") return next === "pay_link_texted" ? "pay_difference" : "approved";
  return revision === 1 ? "declined_revisable" : "declined_final";
}

/**
 * What the decline confirm says (the owner, 2026-12-08: "yes ask are you sure"): on a first price
 * the pro may send one revised price; on the revised one, declining ends the job at the approved
 * amount (D-166 item 21).
 */
export function declineConfirmBody(
  revision: 1 | 2,
): "finalDeclineConfirmRevisable" | "finalDeclineConfirmFinal" {
  return revision === 1 ? "finalDeclineConfirmRevisable" : "finalDeclineConfirmFinal";
}

/** The statuses a customer may still cancel a booking from (§12): before the work starts. */
const CANCELLABLE: ReadonlySet<string> = new Set(["BOOKED", "ON_THE_WAY"]);

/**
 * The amount a late cancel keeps, as the PIN confirms it: the booking's whole total (D-184 item 8),
 * only while it can still be cancelled and the total is the amount the link is bound to.
 * Anything else is null and the page refuses.
 */
export function lateCancelAmount(
  view: { refType?: string; status: string; totals?: { totalCents: number } | undefined },
  linkAmountCents: number | undefined,
): number | null {
  if (view.refType !== "booking" || !CANCELLABLE.has(view.status)) return null;
  if (view.totals === undefined || linkAmountCents === undefined) return null;
  return view.totals.totalCents === linkAmountCents ? linkAmountCents : null;
}

/** Once the pro has started, the service is being rendered: a problem is a dispute, not a cancel. */
const RENDERED: ReadonlySet<string> = new Set([
  "STARTED",
  "FINAL_QUOTE_PENDING",
  "FINAL_APPROVED",
  "DONE",
  "COMPLETED",
  // Ends that charged the customer: the likeliest disputes (review L3).
  "NO_SHOW",
  "CANCELLED_LATE",
]);

/**
 * What the tracking page offers for a booking (the owner, 2026-12-08: "after services is rendered
 * you cant cancel you can only dispute only cancel if service is not rendered"): cancel (asked in
 * chat; a late one comes back as the `late_cancel` PIN page) only before the work starts; from
 * STARTED on, and after an end that charged (a no-show, a late cancel), report a problem (the
 * dispute path); nothing after an end that charged nothing.
 */
export function bookingAction(status: string): "cancel" | "report" | null {
  if (CANCELLABLE.has(status)) return "cancel";
  if (RENDERED.has(status)) return "report";
  return null;
}

/** A slot as its day and time range, in the browser's time zone ("Wed, Dec 9, 9:00 – 11:00 a.m."). */
export function formatSlot(start: string, end: string, locale: Locale): string {
  return new Intl.DateTimeFormat(locale === "fr" ? "fr-CA" : "en-CA", {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).formatRange(new Date(start), new Date(end));
}
