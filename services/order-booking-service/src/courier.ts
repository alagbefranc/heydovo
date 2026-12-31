import type { orderBookingMethods } from "@heydovo/contracts";
import { deliveryServiceMethods, orderBookingEvents } from "@heydovo/contracts";
import { RpcError, RpcOutcomeUnknownError } from "@heydovo/sdk";
import type { RetryChoice } from "@heydovo/sdk";
import type { z } from "zod";

import { emit, keyed, recordKey, remoteCode, SYSTEM, transition } from "./deps";
import type { Deps } from "./deps";
import { linkKey, underLease } from "./lease";
import { afterRequote, cardShare, compensation, noReplyOutcome, withinCap } from "./money";
import { paymentLinks, planFor, recordLinks, replayLinks, withOrder } from "./orders";
import type { AwaitingPayment } from "./orders";
import {
  noCourierCancel,
  noCourierPickup,
  offerIfRefused,
  offerWaitsFor,
  openOffer,
} from "./no-courier";
import { hashPickupCode, newPickupCode } from "./pickup";
import { refuse } from "./refuse";
import { QUICK_MS, reached, RETRY_EVERY_MS } from "./retry";
import { giveBack, giveBackExtra, settle } from "./settle";
import type { OrderRow, Settlement, Tx } from "./store";
import { extraSummaryHash } from "./summary";

/**
 * The courier at ready and the over-cap rules (docs/ALGORITHMS.md §19 step 3; D-022, D-037,
 * D-060): book within the fee shown plus the cap; otherwise re-quote once; still above, absorb up
 * to the cap and ask the customer only about the part above it (absorbed without asking under
 * `deliveryAskMinCents`). No choice in time: absorb a rise up to `deliveryAbsorbMaxCents`, else
 * cancel with a full refund and pay the vendor for the prepared items. Never charged more without
 * consent; staff are not in the loop.
 */

type M = typeof orderBookingMethods;
type In<K extends keyof M> = z.output<M[K]["input"]>;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/**
 * Uber's refusals (the owner, 2026-12-24): the minutes the sweep waits after each one, then an hour
 * each time, until the order is ended (src/deadline.ts, 6 days). Staff are told after the fifth
 * (src/alerts.ts), about six minutes after the order was ready.
 */
const REFUSED_WAIT_MIN = [1, 1, 2, 2, 10, 20, 30];
export const REFUSALS_TOLD = 5;

/** delivery-service's answers that are Uber's own no, as it names them (COURIER_REFUSED: D-241). */
const UBER_SAYS_NO: readonly string[] = ["NO_COVERAGE", "COURIER_REFUSED"];

/**
 * Whether Uber said no, to the quote or to the booking. Anything else is not its refusal: an outage,
 * a lost answer (a courier may be booked, asked again under the same key), an expired quote, an order
 * that has a delivery already, or a request of ours that is wrong. Staff are told of those once an
 * hour has passed (src/alerts.ts `courier_not_booked`).
 */
function refusedByUber(error: unknown): boolean {
  if (!(error instanceof RpcError)) return false;
  const { quote: q, book: b } = deliveryServiceMethods;
  if (error.methodId !== q.id && error.methodId !== b.id) return false;
  return UBER_SAYS_NO.includes(remoteCode(error) ?? "");
}

/** The booking's answer was lost: a courier may be on the way, and the order does not know it. */
const lostBooking = (error: unknown): boolean =>
  error instanceof RpcOutcomeUnknownError && error.methodId === deliveryServiceMethods.book.id;

export type CourierTries = Extract<Settlement, { kind: "courier_tries" }>;
export const courierTries = (order: OrderRow): CourierTries | undefined =>
  order.settlements.find((s): s is CourierTries => s.kind === "courier_tries");

/** Still to be booked: at READY, nothing asked of the customer. */
export const waitsForCourier = (order: OrderRow): boolean =>
  order.status === "READY" && order.courierPending;

/** Whether the sweep asks for the courier now. */
export function courierDue(order: OrderRow, now: number): boolean {
  const next = courierTries(order)?.nextAt;
  return waitsForCourier(order) && (next === undefined || reached(next, now));
}

/**
 * A try that got no courier: when the sweep asks again. After a refusal, longer each time; after
 * anything else (an outage, a fee above the agreed one), at every sweep for ten minutes, then every
 * ten, neither counted as a refusal nor starting the count again. A booking whose answer was lost is
 * asked about at the next sweep, however long the wait had become (once: lost again, it waits as an
 * outage does), so a courier it did book is known to the order before it moves. Best effort:
 * unsaved, it is asked again at the next sweep.
 */
export async function courierTried(
  deps: Deps,
  orderId: string,
  error: unknown,
  correlationId: string,
): Promise<void> {
  const refused = refusedByUber(error);
  const lost = lostBooking(error);
  const log = deps.logger(correlationId);
  const now = deps.now();
  const save = deps.store.tx(
    SYSTEM,
    async (tx) => {
      const order = await tx.order(orderId, true);
      // Booked, cancelled or asked about meanwhile: nothing waits.
      if (order === undefined || !waitsForCourier(order)) return;
      let tries = courierTries(order);
      if (tries === undefined) {
        const since = new Date(now).toISOString();
        const kind = "courier_tries";
        tries = { key: `${orderId}:courier`, kind, done: true, refusals: 0, since, nextAt: since };
        order.settlements.push(tries);
      }
      const waited = now - Date.parse(tries.since ?? tries.nextAt);
      let wait = waited < QUICK_MS || (lost && tries.lost !== true) ? 0 : RETRY_EVERY_MS;
      tries.lost = lost;
      if (refused) {
        wait = (REFUSED_WAIT_MIN[tries.refusals] ?? 60) * MINUTE;
        tries.refusals += 1;
        await offerIfRefused(tx, deps, order, tries, correlationId);
      } else if (waited >= HOUR) {
        log.error("courier not booked", { code: "courier_not_booked", orderId });
      }
      let next = now + wait;
      // Asked at the latest as the customer's time to answer ends, so that the order's end does not
      // wait for the next try (src/no-courier.ts).
      const offer = openOffer(deps, order);
      if (refused && offer !== undefined) {
        next = Math.min(next, Date.parse(offer.replyBy));
      }
      tries.nextAt = new Date(next).toISOString();
      await tx.saveOrder(order);
    },
    "write",
  );
  await save.catch(() => {
    log.warn("courier try not saved", { orderId });
  });
}

async function quote(deps: Deps, order: OrderRow, correlationId: string) {
  if (order.dropoff === undefined) throw new Error("a delivery order without its drop-off");
  const { best } = await deps.clients.delivery.quote(
    {
      pickup: order.pickupAddress,
      dropoff: order.dropoff,
      orderValueCents: order.totals.itemsSubtotalCents,
      readyAt: new Date(deps.now()).toISOString(),
    },
    { correlationId },
  );
  return best;
}

/**
 * Books the courier for `quoteId` and records the booked fee. The quote is written on the order
 * first (`bookingQuoteId`), so a retry after a lost answer books that same quote under the same
 * key (rule 9) and never a second courier. An expired quote is never replaced without a check:
 * after an over-cap decision a fresh quote is booked only at or under the agreed fee; otherwise
 * the whole decision (§19 step 3) is taken again. A failure leaves `courierPending` for the sweep.
 * Asked once per call: the sweep is the retry, so a refusal is never sent twice in a row. True when
 * it ended without a courier and without an error (a fee above the agreed one, a quote expired
 * twice).
 */
async function book(
  deps: Deps,
  orderId: string,
  quoteId: string,
  correlationId: string,
  again = true,
  retry: RetryChoice = "never",
): Promise<boolean> {
  const go = await withOrder(deps, SYSTEM, orderId, (_tx, order) => {
    if (order.status !== "READY" || !order.courierPending) return undefined;
    // Another caller's booking in flight (markReady and the sweep at once): never a second courier.
    if (order.bookingQuoteId !== undefined && order.bookingQuoteId !== quoteId) return undefined;
    order.bookingQuoteId = quoteId;
    // Should this stop before the answer is written down, the next sweep asks for it, however long
    // the wait had become (`courierTried` sets the next one when there is no courier).
    const tries = courierTries(order);
    if (tries !== undefined) tries.nextAt = new Date(deps.now()).toISOString();
    return order;
  });
  if (go === undefined) return false;
  let booked;
  try {
    booked = await askFor(deps, go, quoteId, correlationId, retry);
  } catch (error) {
    if (remoteCode(error) !== "QUOTE_EXPIRED") throw error;
    // Never booked: the next attempt starts from a fresh quote.
    const order = await withOrder(deps, SYSTEM, orderId, (_tx, locked) => {
      if (locked.bookingQuoteId === quoteId) locked.bookingQuoteId = undefined;
      return locked;
    });
    if (order.status !== "READY") return false;
    if (!again) return true;
    const agreed = order.overCap;
    if (agreed === undefined) return tryCourier(deps, orderId, correlationId, false);
    const fresh = await quote(deps, order, correlationId);
    if (fresh.feeCents > agreed.quoteCents) {
      // Above what was agreed or absorbed: never booked without a decision; the sweep tries again
      // with a fresh quote (`courierTried`), and ops are told.
      deps.logger(correlationId).error("courier above the agreed fee", { orderId });
      return true;
    }
    await withOrder(deps, SYSTEM, orderId, (_tx, locked) => {
      if (locked.overCap !== undefined) locked.overCap.quoteId = fresh.quoteId;
    });
    return book(deps, orderId, fresh.quoteId, correlationId, false);
  }
  await withOrder(deps, SYSTEM, orderId, (_tx, order) => {
    order.courierPending = false;
    order.bookingQuoteId = undefined;
    // Not at READY any more, and no courier's event has named this one (src/events.ts).
    if (order.status !== "READY" && order.deliveryId !== booked.deliveryId) {
      // Cancelled meanwhile: the courier goes too, by the one step the order has for it. One that
      // had yet to find this courier, or found none, now names it; one that names it already (the
      // hold deadline's, or another caller's booking of the same quote) stays as it is.
      const named = order.settlements.some(
        (s) => s.kind === "cancel_delivery" && s.deliveryId !== undefined,
      );
      if (!named) {
        order.settlements = order.settlements.filter((s) => s.kind !== "cancel_delivery");
        order.settlements.push({
          key: `${order.id}:cancel-delivery`,
          kind: "cancel_delivery",
          deliveryId: booked.deliveryId,
        });
      }
      return;
    }
    order.deliveryId = booked.deliveryId;
    order.deliveryBookedFeeCents = booked.feeCents;
    order.deliveryProvider = booked.provider;
    order.trackingUrl = booked.trackingUrl;
    if (booked.etaAt !== undefined) order.etaAt = new Date(booked.etaAt);
  });
  await settle(deps, orderId, correlationId);
  return false;
}

/** Asks for the courier of `quoteId`, always under that quote's own key (rule 9): never two. */
async function askFor(
  deps: Deps,
  order: OrderRow,
  quoteId: string,
  correlationId: string,
  retry: RetryChoice,
) {
  const courier = await courierDetails(deps, order, correlationId);
  return deps.clients.delivery.book(
    {
      orderId: order.id,
      quoteId,
      idempotencyKey: `${order.id}:book:${quoteId}`,
      ...(courier === undefined ? {} : { courier }),
    },
    { correlationId, retry },
  );
}

/** delivery-service's answers to `book` that mean no courier is booked on that quote. */
const NONE_BOOKED: readonly string[] = ["QUOTE_EXPIRED", "NOT_FOUND", ...UBER_SAYS_NO];
export const noneBooked = (error: unknown): boolean =>
  NONE_BOOKED.includes(remoteCode(error) ?? "");

/**
 * The courier to cancel with an order that ended while its booking's answer was unknown (D-239):
 * asked for again under the booking's key, so delivery-service answers with the one it booked.
 * Undefined when none is; throws while nobody can say, and the sweep asks again. Should that
 * booking never have reached it, this one may book: it is cancelled at once (src/settle.ts).
 */
export async function courierToCancel(
  deps: Deps,
  order: OrderRow,
  quoteId: string,
  correlationId: string,
): Promise<string | undefined> {
  try {
    return (await askFor(deps, order, quoteId, correlationId, "same-key-once")).deliveryId;
  } catch (error) {
    if (noneBooked(error)) return undefined;
    throw error;
  }
}

/**
 * A booking asked for and never recorded (refused in a way that may pass, or its answer lost):
 * asked again for the same quote under the same key (rule 9), as the sweep's retry does, so a
 * courier it did book is recorded and none is booked twice. The hold deadline asks it before it
 * cancels a READY order, so that courier is cancelled with the order (src/deadline.ts): its one
 * chance, so asked once more in the call when it gets no answer. The end of the no-courier offer
 * asks it too (src/no-courier.ts), once a call, as the sweep does. Throws when there is none.
 */
export async function resolveBooking(
  deps: Deps,
  orderId: string,
  correlationId: string,
  retry: RetryChoice = "same-key-once",
): Promise<void> {
  const order = await deps.store.tx(SYSTEM, (tx) => tx.order(orderId));
  if (order?.status !== "READY" || order.bookingQuoteId === undefined) return;
  if (order.deliveryId !== undefined) return;
  await book(deps, orderId, order.bookingQuoteId, correlationId, false, retry);
}

/**
 * Who the courier meets and what they carry (D-128 item 1), read fresh for each booking and kept
 * nowhere: the store's display name and public phone (vendor-service), the customer's first name
 * and phone (user-service), the items as name and quantity. Anything missing: none at all, never
 * made up (D-129), so delivery-service books nothing (UNAVAILABLE) and the sweep tries again.
 */
async function courierDetails(deps: Deps, order: OrderRow, correlationId: string) {
  // A lookup that fails counts as missing: `book` is still asked, and answers UNAVAILABLE.
  const store = await deps
    .storeContact(order.vendorId, order.locationId, correlationId)
    .catch(() => undefined);
  const contact =
    store === undefined
      ? undefined
      : await deps.clients.users
          .getCourierContact({ userId: order.userId }, { correlationId })
          .catch(() => undefined);
  const firstName = contact?.firstName?.trim() ?? "";
  const items = order.lines
    .filter((l) => l.status !== "refunded")
    .map((l) => ({ name: l.name, quantity: l.qty }));
  if (store === undefined || contact === undefined || firstName === "" || items.length === 0) {
    // Which part is missing, never its value.
    deps.logger(correlationId).warn("courier details missing", {
      orderId: order.id,
      store: store !== undefined,
      contact: contact !== undefined,
      firstName: firstName !== "",
      items: items.length,
    });
    return undefined;
  }
  return {
    storeName: store.storeName,
    storePhone: store.storePhone,
    customerFirstName: firstName,
    customerPhone: contact.phoneE164,
    items,
  };
}

async function absorbed(
  tx: Tx,
  deps: Deps,
  order: OrderRow,
  absorbedCents: number,
  cause: "no_reply" | "payment_not_completed" | "below_ask_minimum",
  correlationId: string,
) {
  const settings = await deps.settings();
  await emit(tx, deps.now, orderBookingEvents["delivery.absorbed_over_cap"], {
    data: {
      orderId: order.id,
      ref: order.ref,
      absorbedCents,
      capCents: settings.deliveryAbsorbCapCents,
      cause,
    },
    actor: { kind: "system" },
    correlationId,
    key: `${order.id}:absorbed_over_cap`,
  });
}

/**
 * At ready (D-060): one try to have the courier (`tryCourier`). Without one, when the sweep asks
 * again is kept with the order (`courierTried`), and the failure still thrown.
 */
export async function bookCourier(deps: Deps, orderId: string, correlationId: string) {
  let without: boolean;
  try {
    without = await tryCourier(deps, orderId, correlationId);
  } catch (error) {
    await courierTried(deps, orderId, error, correlationId);
    throw error;
  }
  if (without) await courierTried(deps, orderId, undefined, correlationId);
}

/**
 * Quote, book or ask (§19 step 3). Retried by the sweep while pending: a booking already asked for
 * is asked again for the same quote; after an over-cap decision (the extra paid, or absorbed) the
 * agreed quote is booked. True as `book`'s.
 */
async function tryCourier(
  deps: Deps,
  orderId: string,
  correlationId: string,
  again = true,
): Promise<boolean> {
  const settings = await deps.settings();
  const order = await deps.store.tx(SYSTEM, (tx) => tx.order(orderId));
  if (order === undefined || !waitsForCourier(order)) return false;
  if (order.bookingQuoteId !== undefined) {
    return book(deps, orderId, order.bookingQuoteId, correlationId, again);
  }
  if (order.overCap !== undefined) {
    // Waiting for the customer, or decided: the agreed quote.
    return order.overCap.extraPaid === true || order.overCap.closed === true
      ? book(deps, orderId, order.overCap.quoteId, correlationId, again)
      : false;
  }
  const shown = order.totals.deliveryFeeCents;
  let best = await quote(deps, order, correlationId);
  if (!withinCap(shown, best.feeCents, settings)) {
    // Prices move: one re-quote of every provider (`overCapRequoteWaitMinutes`).
    best = await quote(deps, order, correlationId);
  }
  const decision = afterRequote(shown, best.feeCents, settings);
  if (decision.kind === "ask") {
    // One question at a time (D-241). A courier Hey Dovo books by itself when nobody answers (D-037)
    // takes the place of an open no-courier offer (src/no-courier.ts): the order is delivered. A
    // dearer one does not: with no answer its question ends the order, sooner than that offer said.
    const outcome = noReplyOutcome(shown, best.feeCents, settings);
    const offerStays = (o: OrderRow) =>
      outcome.kind === "cancel" && openOffer(deps, o) !== undefined;
    if (offerStays(order)) return true;
    const plan = await planFor(deps, order.userId, decision.extraCents, correlationId);
    const hash = await extraSummaryHash({
      orderId: order.id,
      quoteId: best.quoteId,
      extraCents: decision.extraCents,
      paymentPlan: plan,
    });
    await withOrder(deps, SYSTEM, orderId, async (tx, locked) => {
      if (!undecided(locked) || offerStays(locked)) return;
      const replyBy = new Date(deps.now() + settings.overCapReplyMinutes * MINUTE);
      offerWaitsFor(locked, replyBy);
      locked.courierPending = false;
      locked.overCap = {
        quoteId: best.quoteId,
        quoteCents: best.feeCents,
        extraCents: decision.extraCents,
        extraSummaryHash: hash,
        extraPlan: plan,
        replyBy,
      };
      await emit(tx, deps.now, orderBookingEvents["delivery.over_cap"], {
        data: {
          orderId: locked.id,
          ref: locked.ref,
          userId: locked.userId,
          feeShownCents: shown,
          quoteCents: best.feeCents,
          extraCents: decision.extraCents,
          extraSummaryHash: hash,
          replyBy: replyBy.toISOString(),
        },
        actor: { kind: "system" },
        correlationId,
        key: `${locked.id}:over_cap`,
      });
    });
    return false;
  }
  // The quote is claimed under the lock, so a booking made meanwhile by another caller wins.
  const claimed = await withOrder(deps, SYSTEM, orderId, async (tx, locked) => {
    if (!undecided(locked)) return false;
    locked.bookingQuoteId = best.quoteId;
    if (decision.kind === "absorb_below_ask") {
      await absorbed(tx, deps, locked, decision.absorbedCents, "below_ask_minimum", correlationId);
    }
    return true;
  });
  return claimed ? book(deps, orderId, best.quoteId, correlationId, again) : false;
}

/** Still waiting for its first booking decision: no booking in flight, done or asked about. */
const undecided = (order: OrderRow) =>
  waitsForCourier(order) &&
  order.bookingQuoteId === undefined &&
  order.deliveryId === undefined &&
  order.overCap === undefined;

/** The order's over-cap choice while it is open: asked, and neither paid nor closed. */
export function openOverCap(order: OrderRow): OrderRow["overCap"] {
  const choice = order.overCap;
  const open = order.status === "READY" && choice?.extraPaid !== true && choice?.closed !== true;
  return open ? choice : undefined;
}

/** The open over-cap choice of `userId`'s order, or INVALID_TRANSITION. */
function openChoice(order: OrderRow) {
  const choice = openOverCap(order);
  if (choice === undefined) throw refuse("INVALID_TRANSITION");
  return choice;
}

/**
 * Hey Dovo pays the vendor for the prepared items when the customer gets everything back through
 * no fault of the store: the over-cap cancel (D-022, D-037), and the hold deadline once the store
 * had the order ready (D-165, "By fault"). The items subtotal minus the normal commission; tax
 * [CONFIRM with the accountant]; once per order, under one key. `reasonKind`: no courier to be had
 * (D-241); without it the step is the one it always was, sent as `over_cap_cancel`.
 */
export function vendorCompensation(order: OrderRow, reasonKind?: "no_courier"): Settlement {
  return {
    key: `${order.id}:compensate`,
    kind: "compensate",
    amountCents: compensation(order.totals.itemsSubtotalCents, order.commissionBps),
    ...(reasonKind === undefined ? {} : { reasonKind }),
  };
}

/**
 * Cancels an over-cap order: everything back to the customer, the vendor paid for the prepared
 * items (`vendorCompensation`).
 */
export async function overCapCancel(
  tx: Tx,
  deps: Deps,
  order: OrderRow,
  by: "user" | "system",
  correlationId: string,
): Promise<number> {
  const refundCents = order.totals.totalCents;
  order.settlements.push(
    ...giveBack(order, "all", "over_cap_cancel", "courier above the cap", "overcap-cancel"),
    vendorCompensation(order),
  );
  order.settlements.push(...giveBackExtra(order, "over_cap_cancel", "courier above the cap"));
  if (order.overCap !== undefined) order.overCap.closed = true;
  order.courierPending = false;
  await transition(tx, deps.now, order, "CANCELLED", { kind: by }, "over_cap_cancel");
  // What the customer is told: the card's amount (D-159).
  const toCard = cardShare(order, refundCents);
  await emit(tx, deps.now, orderBookingEvents["order.cancelled"], {
    data: {
      orderId: order.id,
      ref: order.ref,
      by,
      reason: "courier above the cap",
      refundCents: toCard,
    },
    actor: by === "user" ? { kind: "user", id: order.userId } : { kind: "system" },
    correlationId,
    key: `${order.id}:cancelled`,
  });
  return toCard;
}

/**
 * READY → READY_FOR_PICKUP, by the customer's choice: the delivery fee and its tax come back (§12),
 * and `order.ready` carries a new pickup code. What the card gets back (D-159).
 */
export async function switchToPickup(
  tx: Tx,
  deps: Deps,
  order: OrderRow,
  why: { kind: "over_cap_pickup" | "no_courier_pickup"; reason: string; tag: string },
  correlationId: string,
): Promise<number> {
  const refundCents = order.totals.deliveryFeeCents + order.deliveryFeeTaxCents;
  order.settlements.push(...giveBack(order, refundCents, why.kind, why.reason, why.tag));
  await transition(tx, deps.now, order, "READY_FOR_PICKUP", { kind: "user" }, why.kind);
  const t = order.totals;
  t.feesTaxCents -= order.deliveryFeeTaxCents;
  t.taxCents -= order.deliveryFeeTaxCents;
  t.totalCents -= refundCents;
  t.deliveryFeeCents = 0;
  order.deliveryFeeTaxCents = 0;
  order.fulfilment = "pickup";
  // Kept, closed: an extra's payment link paid after this goes back (`extraPaid`).
  if (order.overCap !== undefined) order.overCap.closed = true;
  // The pickup hold (`pickupHoldMinutes`) counts from now.
  order.readyAt = new Date(deps.now());
  const pickupCode = newPickupCode();
  order.pickupCodeHash = await hashPickupCode(order.id, pickupCode);
  await emit(tx, deps.now, orderBookingEvents["order.ready"], {
    data: {
      orderId: order.id,
      ref: order.ref,
      readyAt: order.readyAt.toISOString(),
      fulfilment: "pickup",
      pickupCode,
    },
    actor: { kind: "user", id: order.userId },
    correlationId,
    key: `${order.id}:ready:pickup`,
  });
  return cardShare(order, refundCents);
}

const OVER_CAP_PICKUP = {
  kind: "over_cap_pickup",
  reason: "switched to pickup",
  tag: "overcap-pickup",
} as const;

/**
 * Switch to pickup or cancel (one tap or one answer, no PIN, D-079): from the over-cap page (D-074),
 * or the answer to the no-courier offer (D-241, src/no-courier.ts). An order has one of them open at
 * most.
 */
export async function chooseOverCapOption(
  deps: Deps,
  input: In<"chooseOverCapOption">,
  correlationId: string,
) {
  return keyed(
    deps,
    { kind: "user", userId: input.userId },
    "chooseOverCapOption",
    input,
    async (k) => {
      const out = await withOrder(
        deps,
        { kind: "user", userId: input.userId },
        input.orderId,
        async (tx, order) => {
          const offered = openOffer(deps, order) !== undefined;
          if (!offered) openChoice(order);
          let refundCents: number;
          if (input.choice === "cancel") {
            refundCents = offered
              ? await noCourierCancel(tx, deps, order, "user", correlationId)
              : await overCapCancel(tx, deps, order, "user", correlationId);
          } else {
            refundCents = offered
              ? await noCourierPickup(tx, deps, order, correlationId)
              : await switchToPickup(tx, deps, order, OVER_CAP_PICKUP, correlationId);
          }
          return recordKey(tx, k, { ref: order.ref, status: order.status, refundCents });
        },
        { userId: input.userId, key: k },
      );
      await settle(deps, input.orderId, correlationId);
      return out;
    },
  );
}

/** YES to paying the extra (D-022): the extra's own summary, then its PIN or payment link. */
export async function requestExtraConfirmation(
  deps: Deps,
  input: In<"requestExtraConfirmation">,
  correlationId: string,
): Promise<AwaitingPayment> {
  // A repeat (D-164): the extra's link minted again while its choice is open, agreed (`payBy`)
  // and not past it; `payBy` is not moved.
  const replay = replayLinks(deps, correlationId, async () => {
    const order = await deps.store.tx(SYSTEM, (tx) => tx.order(input.orderId));
    if (order?.userId !== input.userId) throw refuse("NOT_FOUND");
    const extra = openChoice(order);
    if (
      extra.extraSummaryHash !== input.summaryHash ||
      extra.payBy === undefined ||
      extra.payBy.getTime() <= deps.now()
    ) {
      throw refuse("INVALID_TRANSITION");
    }
    return {
      ref: order,
      plan: extra.extraPlan,
      hash: extra.extraSummaryHash,
      part: "delivery_extra",
      refType: "order",
    };
  });
  return keyed(
    deps,
    { kind: "user", userId: input.userId },
    "requestExtraConfirmation",
    input,
    async (k) => {
      const order = await deps.store.tx(SYSTEM, (tx) => tx.order(input.orderId));
      if (order?.userId !== input.userId) throw refuse("NOT_FOUND");
      const extra = openChoice(order);
      if (extra.extraSummaryHash !== input.summaryHash) throw refuse("SUMMARY_CHANGED");
      if (deps.now() > extra.replyBy.getTime()) throw refuse("INVALID_TRANSITION");
      // Read before the lease, so the mint is the only call to another service under it (review L5).
      const settings = await deps.settings();
      // The link's mint lease (D-164 amended) from before the mint until the answer is recorded;
      // under it, the choice must still be open on this extra's summary with no YES answered yet
      // (`payBy` is set when one is): a YES under another confirm key has its link texted.
      const lease = {
        link: linkKey(order.id, "delivery_extra", extra.extraSummaryHash),
        first: async (tx: Tx) => {
          const now = await tx.order(order.id);
          if (now === undefined) throw refuse("NOT_FOUND");
          const open = openChoice(now);
          if (open.extraSummaryHash !== extra.extraSummaryHash) throw refuse("SUMMARY_CHANGED");
          if (open.payBy !== undefined) throw refuse("INVALID_TRANSITION");
        },
      };
      return underLease(deps, k, lease, async () => {
        // A link under the extra's key that can no longer be minted (LINK_EXPIRED, or the PIN
        // link's IDEMPOTENCY_KEY_REUSED) is SUMMARY_CHANGED with nothing changed: the extra's
        // summary is fixed for the choice, which the page or the no-reply rule closes.
        const links = await paymentLinks(
          deps,
          order,
          extra.extraPlan,
          extra.extraSummaryHash,
          "delivery_extra",
          correlationId,
        );
        // Never longer than a summary lives (`summaryTtlMin`), whatever the link says.
        const payBy = Math.min(
          Date.parse(links.expiresAt),
          deps.now() + settings.summaryTtlMin * MINUTE,
        );
        return withOrder(
          deps,
          SYSTEM,
          order.id,
          (tx, locked) => {
            const open = openChoice(locked);
            open.payBy = new Date(payBy);
            return recordLinks(tx, k, {
              status: "AWAITING_PAYMENT" as const,
              paymentPlan: extra.extraPlan,
              ...links,
            });
          },
          { key: k },
        );
      });
    },
    replay,
  );
}

/**
 * The agreed extra was paid (a `delivery_extra` card hold, or a link payment): book the courier.
 * Paid after the choice closed (switched to pickup, cancelled, absorbed, or the order moved on):
 * it goes straight back, never kept. A booking that fails is left to the sweep.
 */
export async function extraPaid(
  deps: Deps,
  orderId: string,
  holdId: string | undefined,
  correlationId: string,
  eventId?: string,
): Promise<void> {
  const book = await withOrder(
    deps,
    SYSTEM,
    orderId,
    (_tx, order) => {
      const extra = order.overCap;
      if (extra === undefined) return false;
      const byLink = holdId === undefined;
      // The same payment reported again: nothing more to record (nor to give back, once given back
      // with a switch to pickup, src/no-courier.ts).
      if (
        (extra.extraPaid === true || extra.extraBack === true) &&
        (byLink ? extra.extraByLink === true : extra.extraHoldId === holdId)
      ) {
        return true;
      }
      const open = order.status === "READY" && extra.extraPaid !== true && extra.closed !== true;
      if (!open) {
        lateMoney(order, extra.extraCents, holdId, "extra");
        return false;
      }
      extra.extraPaid = true;
      extra.extraByLink = byLink;
      if (!byLink) extra.extraHoldId = holdId;
      order.courierPending = true;
      return true;
    },
    eventId === undefined ? {} : { eventId },
  );
  if (book) {
    await bookCourier(deps, orderId, correlationId).catch(() => {
      deps.logger(correlationId).warn("courier booking pending", { orderId });
    });
  }
  await settle(deps, orderId, correlationId);
}

/**
 * Money taken for something no longer waiting for it: it goes straight back, once. The courier's
 * extra says so (D-223: from its own payment, a refund beside the order's).
 */
export function lateMoney(
  order: OrderRow,
  amountCents: number,
  holdId: string | undefined,
  tag: "extra" | "hold" | "link",
): void {
  const key = `${order.id}:late:${tag}`;
  if (order.settlements.some((s) => s.key === key)) return;
  order.settlements.push(
    holdId === undefined
      ? {
          key,
          kind: "refund",
          amountCents,
          reasonKind: "customer_cancelled",
          reason: "payment after the order closed",
          ...(tag === "extra" ? { part: "delivery_extra" as const } : {}),
        }
      : { key, kind: "release", holdId },
  );
}

/** No choice in time, or an agreed extra not paid by its link's expiry (D-037). */
export async function overCapTimeout(deps: Deps, orderId: string, correlationId: string) {
  const settings = await deps.settings();
  const decided = await withOrder(deps, SYSTEM, orderId, async (tx, order) => {
    const extra = order.overCap;
    if (order.status !== "READY" || extra === undefined) return;
    if (extra.extraPaid === true || extra.closed === true) return;
    if (deps.now() <= (extra.payBy ?? extra.replyBy).getTime()) return;
    const cause = extra.payBy === undefined ? "no_reply" : "payment_not_completed";
    const outcome = noReplyOutcome(order.totals.deliveryFeeCents, extra.quoteCents, settings);
    if (outcome.kind === "absorb") {
      extra.closed = true; // nothing more is asked of the customer
      order.courierPending = true; // booked now, or by the sweep if this booking fails
      await absorbed(tx, deps, order, outcome.riseCents, cause, correlationId);
      return { book: extra.quoteId };
    }
    const refundCents = await overCapCancel(tx, deps, order, "system", correlationId);
    await emit(tx, deps.now, orderBookingEvents["delivery.over_cap_cancelled"], {
      data: { orderId: order.id, ref: order.ref, riseCents: outcome.riseCents, refundCents, cause },
      actor: { kind: "system" },
      correlationId,
      key: `${order.id}:over_cap_cancelled`,
    });
    return { book: undefined };
  });
  if (decided?.book !== undefined) await bookCourier(deps, orderId, correlationId);
  else if (decided !== undefined) await settle(deps, orderId, correlationId);
}
