import { orderBookingEvents } from "@heydovo/contracts";
import type { CaptureSplits, orderBookingMethods } from "@heydovo/contracts";
import type { z } from "zod";

import {
  cancelled,
  holdDeadlineOf,
  lateTerms,
  moveBooking,
  releaseBookingSlot,
  settleBooking,
} from "./bookings";
import { CALLOUT_TAX_CATEGORY } from "./bookings";
import { claimKey, conflict, emit, keyed, recordKey, SYSTEM } from "./deps";
import type { Deps } from "./deps";
import { commissionOf, priceOrder } from "./money";
import { withBooking } from "./orders";
import { bookingSplits } from "./pro";
import { refuse } from "./refuse";
import type { BookingRow, FinalQuote, StatusEventRow, Tx } from "./store";
import { canonicalJson, sha256Hex } from "./summary";
import { envelopeActor, mayWrite, mover, rlsActor } from "./vendor";

/**
 * Order-booking C, money at the end (Task 3 item 7; D-166 items 2 to 6, 17 to 21; D-169; D-184):
 * the pro's final price, the customer's answer on the final-price page, the charge through the
 * wallet once the price is approved and paid (this service never moves money itself: each step is a
 * keyed wallet call after commit, src/bookings.ts `settleBooking`), the one reminder, the end of
 * every wait, and the late cancel confirmed by the PIN on its page. Bookings are paid by link only,
 * so a higher price is paid by a second link for the difference and no price needs the PIN.
 */

type In<M extends keyof typeof orderBookingMethods> = z.output<
  (typeof orderBookingMethods)[M]["input"]
>;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** A final price waits this long for its answer, or for the one revision after a decline (item 5). */
export const FINAL_WAIT_MS = DAY;
/** The one reminder of an unanswered price goes this long before its wait ends (D-184). */
export const FINAL_REMIND_BEFORE_MS = 12 * HOUR;
/** Stripe charges nothing under CAD $0.50 (D-174 item 7): no extra below it is ever asked. */
export const STRIPE_MIN_CENTS = 50;
/**
 * A difference's pay link is minted only while this much of the wait is left, so a link (30
 * minutes; a checkout session 31) can never be paid after the wait ended (review H2).
 */
export const PAY_LINK_LEFT_MS = 35 * MINUTE;
/** An approved higher price always leaves the customer this long to pay (review H2). */
export const PAY_WINDOW_MS = HOUR;

/** The final price's summary (§4): what the page shows and the customer's answer must match. */
const finalHash = (
  b: BookingRow,
  q: Omit<FinalQuote, "summaryHash" | "state" | "expiresAt" | "declines">,
) =>
  sha256Hex(
    canonicalJson({
      kind: "final_price",
      bookingId: b.id,
      revision: q.revision,
      finalAmountCents: q.amountCents,
      taxCents: q.taxCents,
      totalCents: q.totalCents,
      approvedCents: b.totals.totalCents,
      extraCents: q.extraCents,
      notes: q.notes,
    }),
  );

/** The final price's totals as shown: the whole job as one line, the fees as approved (item 3). */
export function finalTotals(b: BookingRow, q: FinalQuote) {
  const feesTaxCents = b.totals.feesTaxCents;
  return {
    itemsSubtotalCents: q.amountCents,
    itemsTaxCents: q.taxCents - feesTaxCents,
    feesTaxCents,
    taxCents: q.taxCents,
    deliveryFeeCents: 0,
    serviceFeeCents: b.totals.serviceFeeCents,
    totalCents: q.totalCents,
  };
}

/** A consume of this revision's links not yet acknowledged by auth-security (PR #135 review M1). */
const consumePending = (b: BookingRow) =>
  b.settlements.some((s) => s.kind === "consume" && s.done !== true);

/** Uses up the revision's `final_price` links after commit, once (D-169 M2, D-172 item 7). */
function consume(b: BookingRow): void {
  const q = b.finalQuote;
  if (q === undefined) return;
  const key = `consume:${b.id}:${q.revision}`;
  if (b.settlements.some((s) => s.key === key)) return;
  b.settlements.push({ key, kind: "consume" });
}

/** When the price's wait ends: 24 hours on, or the hold deadline if sooner (item 21, D-165). */
async function waitEnd(tx: Tx, b: BookingRow, now: number): Promise<number> {
  const deadline = holdDeadlineOf(b, await tx.statusEvents("booking", b.id));
  return Math.min(now + FINAL_WAIT_MS, deadline ?? Infinity);
}

/** The pro's final price (D-166 items 3, 21): from STARTED, once more after a decline. */
export async function submitFinalQuote(
  deps: Deps,
  input: In<"submitFinalQuote">,
  correlationId: string,
) {
  if (!deps.bookingsLifecycle) throw refuse("NOT_FOUND");
  const { actor } = input;
  mayWrite(actor);
  const read = () => deps.store.tx(rlsActor(actor), (tx) => tx.bookingByRef(input.ref));
  let found = await read();
  if (found?.vendorId !== actor.vendorId) throw refuse("NOT_FOUND");
  // The whole job, call-out included, never below it (item 3).
  if (input.finalAmountCents < found.calloutFeeCents) throw refuse("VALIDATION_FAILED");
  // Never a new revision while the last one's links may still be open (PR #135 review M1).
  if (consumePending(found)) {
    await settleBooking(deps, found.id, correlationId);
    found = await read();
    if (found === undefined || consumePending(found)) throw refuse("UNAVAILABLE");
  }
  const priced = priceOrder({
    lines: [{ unitPriceCents: input.finalAmountCents, qty: 1, taxCategory: CALLOUT_TAX_CATEGORY }],
    deliveryFeeCents: 0,
    serviceFeeCents: found.totals.serviceFeeCents,
    rates: await deps.taxRates(found.province),
  }).totals;
  // The call-out's charge stays as approved, the difference its own part: neither may go below 0.
  if (
    priced.feesTaxCents !== found.totals.feesTaxCents ||
    priced.itemsTaxCents < found.totals.itemsTaxCents
  ) {
    deps.logger(correlationId).error("final price", {
      code: "final_tax_changed",
      bookingId: found.id,
    });
    throw refuse("UNAVAILABLE");
  }
  const extraCents = priced.totalCents - found.totals.totalCents;
  // Under Stripe's minimum the difference cannot be charged (D-174 item 7, [CONFIRM owner]).
  if (extraCents > 0 && extraCents < STRIPE_MIN_CENTS) throw refuse("VALIDATION_FAILED");
  const bookingId = found.id;
  return keyed(deps, rlsActor(actor), "submitFinalQuote", input, (k) =>
    deps.store.tx(
      rlsActor(actor),
      async (tx) => {
        await claimKey(tx, k);
        const b = await tx.booking(bookingId, true);
        if (b === undefined) throw refuse("NOT_FOUND");
        const now = deps.now();
        const prior = b.finalQuote;
        const may =
          b.status === "STARTED" &&
          (prior === undefined ||
            (prior.state === "declined" &&
              prior.revision === 1 &&
              now < prior.expiresAt.getTime()));
        if (!may) return conflict(tx, b, "booking");
        if (consumePending(b)) throw refuse("UNAVAILABLE");
        const expiresAt = await waitEnd(tx, b, now);
        if (expiresAt <= now) return conflict(tx, b, "booking");
        const revision = prior === undefined ? 1 : 2;
        const base = {
          amountCents: input.finalAmountCents,
          revision,
          extraCents,
          taxCents: priced.taxCents,
          totalCents: priced.totalCents,
          notes: input.notes,
        } as const;
        b.finalQuote = {
          ...base,
          summaryHash: await finalHash(b, base),
          state: "pending",
          expiresAt: new Date(expiresAt),
          declines: revision - 1,
        };
        await moveBooking(tx, deps.now, b, "FINAL_QUOTE_PENDING", mover(actor));
        await emit(tx, deps.now, orderBookingEvents["booking.final_quote_sent"], {
          data: { bookingId: b.id, ref: b.ref, finalAmountCents: input.finalAmountCents },
          actor: envelopeActor(actor),
          correlationId,
          key: `${b.id}:final_quote:${revision}`,
        });
        await tx.saveBooking(b);
        return recordKey(tx, k, { ref: b.ref, status: b.status });
      },
      "write",
    ),
  );
}

/** The newest price of the user's own booking (behind the flag); NOT_FOUND otherwise. */
async function ownQuote(deps: Deps, refId: string, userId: string) {
  if (!deps.bookingsLifecycle) throw refuse("NOT_FOUND");
  const b = await deps.store.tx(SYSTEM, (tx) => tx.booking(refId));
  if (b?.userId !== userId || b.finalQuote === undefined) throw refuse("NOT_FOUND");
  return { b, q: b.finalQuote };
}

/** The final-price page's read (D-166 item 18). Link payers only: no card, no PIN. */
export async function getFinalQuote(deps: Deps, input: In<"getFinalQuote">) {
  const { b, q } = await ownQuote(deps, input.refId, input.userId);
  return {
    ref: b.ref,
    vendorName: b.vendorName,
    serviceName: b.serviceName,
    ...(q.notes === undefined ? {} : { work: q.notes }),
    totals: finalTotals(b, q),
    approvedCents: b.totals.totalCents,
    extraCents: q.extraCents,
    needsPin: false,
    revision: q.revision,
    state: q.state,
    summaryHash: q.summaryHash,
  };
}

/**
 * The link the customer needs now (D-184), never kept here: the current price's `final_price` page
 * while it waits; the difference's pay link once a higher price is approved and not yet paid.
 */
export async function getFinalQuoteLink(
  deps: Deps,
  input: In<"getFinalQuoteLink">,
  correlationId: string,
) {
  const { b, q } = await ownQuote(deps, input.refId, input.userId);
  const now = deps.now();
  const open = now < q.expiresAt.getTime();
  const call = { correlationId, retry: "same-key-once" as const };
  if (open && b.status === "FINAL_QUOTE_PENDING" && q.state === "pending") {
    const link = await deps.clients.auth.createSecureLink(
      {
        purpose: "final_price",
        userId: b.userId,
        refType: "booking",
        refId: b.id,
        summaryHash: q.summaryHash,
        idempotencyKey: `final_price:${await sha256Hex(input.idempotencyKey)}`,
      },
      call,
    );
    return { url: link.url, expiresAt: link.expiresAt, purpose: "final_price" as const };
  }
  if (
    b.status === "FINAL_APPROVED" &&
    q.extraCents > 0 &&
    q.holdId === undefined &&
    now + PAY_LINK_LEFT_MS <= q.expiresAt.getTime()
  ) {
    const link = await deps.clients.wallet.createPaymentLink(
      {
        userId: b.userId,
        refType: "booking",
        refId: b.id,
        amountCents: q.extraCents,
        part: "final_extra",
        summaryHash: q.summaryHash,
        slotEndsAt: b.slotEnd.toISOString(),
        // A key per caller key (review H1): the wallet's link for a key is terminal once used or
        // expired, so a new key gets a new link; the wallet closes the older one and takes one
        // payment per part.
        idempotencyKey: `${b.id}:final-link:${q.revision}:${await sha256Hex(input.idempotencyKey)}`,
      },
      call,
    );
    return { url: link.url, expiresAt: link.expiresAt, purpose: "pay_link" as const };
  }
  throw refuse("NOT_FOUND");
}

/**
 * The capture lines of the difference (D-174 item 1): the price above the call-out and its tax,
 * and the commission on the final pre-tax total less what the call-out's part takes, so the two
 * parts together take §3's rounding of the rate on the whole job.
 */
function extraSplits(b: BookingRow, q: FinalQuote): z.input<typeof CaptureSplits> {
  const t = finalTotals(b, q);
  return {
    vendorId: b.vendorId,
    itemsSubtotalCents: q.amountCents - b.calloutFeeCents,
    vendorCollectedTaxCents: t.itemsTaxCents - b.totals.itemsTaxCents,
    platformRemittedItemsTaxCents: 0,
    commissionBps: b.commissionBps,
    commissionCents:
      commissionOf(q.amountCents, b.commissionBps) -
      commissionOf(b.calloutFeeCents, b.commissionBps),
    serviceFeeCents: 0,
    feesTaxCents: 0,
    deliveryFeeShownCents: 0,
  };
}

/**
 * DONE and charged (D-166 items 3, 5): the call-out's hold for the approved call-out, then, for an
 * approved higher price, the difference's own hold; in that order, one after the other
 * (`settleBooking` stops at the first step not taken), never more than the customer approved and
 * paid. `booking.completed` follows once every capture is taken.
 */
async function charge(tx: Tx, deps: Deps, b: BookingRow, reason?: string): Promise<void> {
  await moveBooking(tx, deps.now, b, "DONE", "system", reason);
  b.settlements.push({
    key: `${b.id}:capture`,
    kind: "capture",
    holdId: b.holdId,
    part: "order",
    splits: bookingSplits(b),
  });
  const q = b.finalQuote;
  if (reason === undefined && q !== undefined && q.extraCents > 0) {
    b.settlements.push(extraCapture(b, q));
  }
}

/** The difference's capture step, from its own hold only (D-174 item 1). */
const extraCapture = (b: BookingRow, q: FinalQuote) => ({
  key: `${b.id}:capture-extra`,
  kind: "capture" as const,
  holdId: q.holdId,
  part: "final_extra" as const,
  splits: extraSplits(b, q),
});

/**
 * A wait that ended with no price agreed and paid (unanswered, declined twice, no revision, the
 * difference unpaid, or the hold deadline; D-166 items 5, 19, 21): the approved call-out alone,
 * the booking done, staff alerted to settle the rest with the pro. Nothing above the approved
 * amount is ever charged here.
 */
export async function endCalloutOnly(
  tx: Tx,
  deps: Deps,
  b: BookingRow,
  reason: string,
  correlationId: string,
): Promise<void> {
  // The capture first, the links used up after it (a consume failing never holds the charge back).
  await charge(tx, deps, b, reason);
  consume(b);
  deps.logger(correlationId).error("final price unsettled", {
    code: "final_price_unsettled",
    bookingId: b.id,
  });
}

/** The customer's answer on the final-price page (D-166 items 2, 4, 5, 18, 21). */
export async function answerFinalQuote(
  deps: Deps,
  input: In<"answerFinalQuote">,
  correlationId: string,
) {
  if (!deps.bookingsLifecycle) throw refuse("NOT_FOUND");
  const out = await keyed(deps, SYSTEM, "answerFinalQuote", input, (k) =>
    withBooking(
      deps,
      input.refId,
      async (tx, b) => {
        const q = b.finalQuote;
        if (b.userId !== input.userId || q === undefined) throw refuse("NOT_FOUND");
        const now = deps.now();
        if (
          b.status !== "FINAL_QUOTE_PENDING" ||
          q.state !== "pending" ||
          now >= q.expiresAt.getTime()
        ) {
          return conflict(tx, b, "booking");
        }
        if (input.summaryHash !== q.summaryHash) throw refuse("SUMMARY_CHANGED");
        let next: "none" | "pay_link_texted" = "none";
        if (input.answer === "approve") {
          q.state = "approved";
          await moveBooking(tx, deps.now, b, "FINAL_APPROVED", "user");
          if (q.extraCents === 0) await charge(tx, deps, b);
          else {
            next = "pay_link_texted";
            // Time to pay the difference (review H2), never past the hold deadline.
            const events = await tx.statusEvents("booking", b.id);
            const payBy = Math.min(now + PAY_WINDOW_MS, holdDeadlineOf(b, events) ?? Infinity);
            if (payBy > q.expiresAt.getTime()) q.expiresAt = new Date(payBy);
          }
          consume(b);
        } else {
          q.state = "declined";
          q.declines = q.revision;
          await moveBooking(tx, deps.now, b, "STARTED", "user");
          if (q.revision === 2) {
            await endCalloutOnly(tx, deps, b, "final_price_declined", correlationId);
          } else {
            consume(b);
            // The one revision's wait (item 21), never past the hold deadline.
            q.expiresAt = new Date(await waitEnd(tx, b, now));
          }
        }
        await emit(tx, deps.now, orderBookingEvents["booking.final_quote_answered"], {
          data: {
            bookingId: b.id,
            ref: b.ref,
            answer: input.answer,
            revision: q.revision,
            extraCents: input.answer === "approve" ? q.extraCents : 0,
          },
          actor: { kind: "user", id: b.userId },
          correlationId,
          key: `${b.id}:final_answer:${q.revision}`,
        });
        return recordKey(tx, k, { ref: b.ref, status: b.status, next });
      },
      k,
    ),
  );
  // After commit: the captures in turn, then the links used up (a failure is the sweep's).
  await settleBooking(deps, input.refId, correlationId);
  return out;
}

/**
 * The difference of an approved higher price, paid (its `hold.created`, an id other than the
 * call-out's hold): DONE and charged while the price still stands. Paid after its wait ended (the
 * call-out already charged alone): the customer approved this price and paid it, and a checkout
 * link is charged at once, so it is captured as approved (never refunded from the call-out's
 * charge, never left stuck; review H2) and ops told, since staff were told to settle the rest.
 * Its `payment.succeeded`, which carries no hold id, changes nothing. Undefined: not the difference.
 */
export function differencePayment(
  b: BookingRow,
  userId: string,
  amountCents: number,
  holdId: string | undefined,
) {
  const q = b.finalQuote;
  if (q?.state !== "approved" || q.extraCents === 0 || amountCents !== q.extraCents)
    return undefined;
  if (b.userId !== userId) return undefined;
  if (holdId === undefined) {
    // The call-out's own payment if the amounts happen to be equal; else the difference's companion.
    const callout = b.paymentPlan.linkCents + b.paymentPlan.walletCents;
    if (amountCents === callout) return undefined;
    return (_tx: Tx, _deps: Deps, _correlationId: string) =>
      Promise.resolve(undefined as "settle" | undefined);
  }
  if (b.holdId === undefined || holdId === b.holdId) return undefined;
  return async (tx: Tx, deps: Deps, correlationId: string): Promise<"settle" | undefined> => {
    if (q.holdId !== undefined) return undefined;
    q.holdId = holdId;
    if (b.status === "FINAL_APPROVED") {
      await charge(tx, deps, b);
      return "settle";
    }
    deps.logger(correlationId).error("final extra paid late", {
      code: "final_extra_paid_late",
      bookingId: b.id,
    });
    b.settlements.push(extraCapture(b, q));
    return "settle";
  };
}

/**
 * The sweep's step for a final price (behind BOOKINGS_LIFECYCLE_ENABLED): its one reminder (the
 * same `booking.final_quote_sent` again, D-184), and the end of its wait. True when it acted.
 */
export async function finalStep(deps: Deps, b: BookingRow, correlationId: string) {
  const q = b.finalQuote;
  if (q === undefined) return noPrice(deps, b, correlationId);
  const ends = (x: BookingRow) =>
    x.finalQuote !== undefined &&
    deps.now() >= x.finalQuote.expiresAt.getTime() &&
    (x.status === "FINAL_QUOTE_PENDING" ||
      x.status === "FINAL_APPROVED" ||
      (x.status === "STARTED" && x.finalQuote.state === "declined"));
  if (ends(b)) {
    const ended = await withBooking(deps, b.id, async (tx, locked) => {
      if (!ends(locked)) return false;
      const why =
        locked.status === "FINAL_APPROVED"
          ? "final_extra_unpaid"
          : locked.status === "STARTED"
            ? "final_price_declined"
            : "final_price_unanswered";
      await endCalloutOnly(tx, deps, locked, why, correlationId);
      return true;
    });
    if (ended) await settleBooking(deps, b.id, correlationId);
    return ended;
  }
  const remind = (x: BookingRow) =>
    x.status === "FINAL_QUOTE_PENDING" &&
    x.finalQuote?.state === "pending" &&
    x.finalQuote.remindedAt === undefined &&
    deps.now() >= x.finalQuote.expiresAt.getTime() - FINAL_REMIND_BEFORE_MS;
  if (!remind(b)) return false;
  return withBooking(deps, b.id, async (tx, locked) => {
    if (!remind(locked) || locked.finalQuote === undefined) return false;
    locked.finalQuote.remindedAt = new Date(deps.now());
    await emit(tx, deps.now, orderBookingEvents["booking.final_quote_sent"], {
      data: {
        bookingId: locked.id,
        ref: locked.ref,
        finalAmountCents: locked.finalQuote.amountCents,
      },
      actor: { kind: "system" },
      correlationId,
      key: `${locked.id}:final_quote:${locked.finalQuote.revision}:reminder`,
    });
    return true;
  });
}

/**
 * The late cancel confirmed with the PIN on its page (`pin.verified`, purpose `late_cancel`; D-079,
 * D-166 items 6, 17; D-170 item 1): only for exactly the booking, the amount kept (its whole total)
 * and its summary, and only while the cancel is still late (BOOKED or ON_THE_WAY, the pro not
 * started). CANCELLED_LATE, nothing back: the whole total charged (the pro the call-out less
 * commission, Hey Dovo the service fee), `booking.cancelled` (late), then the slot freed. Anything
 * else changes nothing.
 */
export async function lateCancelled(
  deps: Deps,
  data: { userId: string; refId: string; amountCents: number; summaryHash: string },
  event: { id: string; correlationId: string },
): Promise<void> {
  const done = await withBooking(
    deps,
    data.refId,
    async (tx, b) => {
      if (
        b.userId !== data.userId ||
        data.amountCents !== b.totals.totalCents ||
        data.summaryHash !== b.summaryHash
      ) {
        return false;
      }
      const events: StatusEventRow[] = await tx.statusEvents("booking", b.id);
      if (!lateTerms(b, deps.now(), events)) return false;
      await moveBooking(tx, deps.now, b, "CANCELLED_LATE", "user");
      b.settlements.push({
        key: `${b.id}:capture`,
        kind: "capture",
        holdId: b.holdId,
        part: "order",
        splits: bookingSplits(b),
      });
      await cancelled(
        tx,
        deps,
        b,
        { by: "user", reason: "late cancel", refundCents: 0, late: true },
        event.correlationId,
      );
      return true;
    },
    undefined,
    event.id,
  );
  if (!done) return;
  const b = await deps.store.tx(SYSTEM, (tx) => tx.booking(data.refId));
  await settleBooking(deps, data.refId, event.correlationId);
  if (b !== undefined) await releaseBookingSlot(deps, b, event.correlationId);
}

/**
 * A booking charged at once (its slot over 5 days from its link: no hold deadline, D-165) started
 * and never priced (review M2): a day after its slot ends, the approved call-out alone, DONE, staff
 * told, as at the hold deadline.
 */
async function noPrice(deps: Deps, b: BookingRow, correlationId: string) {
  const due = (x: BookingRow) =>
    x.status === "STARTED" &&
    x.finalQuote === undefined &&
    deps.now() >= x.slotEnd.getTime() + FINAL_WAIT_MS;
  if (!due(b)) return false;
  const ended = await withBooking(deps, b.id, async (tx, locked) => {
    if (!due(locked)) return false;
    // A booking with a hold deadline is ended by it (src/bookings.ts `bookingDeadline`).
    if (holdDeadlineOf(locked, await tx.statusEvents("booking", locked.id)) !== undefined) {
      return false;
    }
    await endCalloutOnly(tx, deps, locked, "no_final_price", correlationId);
    return true;
  });
  if (ended) await settleBooking(deps, b.id, correlationId);
  return ended;
}
