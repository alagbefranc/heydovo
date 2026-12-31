import { orderBookingEvents } from "@heydovo/contracts";

import {
  courierDue,
  courierTried,
  courierTries,
  noneBooked,
  REFUSALS_TOLD,
  resolveBooking,
  switchToPickup,
  vendorCompensation,
  waitsForCourier,
} from "./courier";
import type { CourierTries } from "./courier";
import { emit, SYSTEM, transition } from "./deps";
import type { Deps } from "./deps";
import { cardShare } from "./money";
import { withOrder } from "./orders";
import { giveBack, giveBackExtra, settle } from "./settle";
import type { OrderRow, Settlement, Tx } from "./store";

/**
 * No courier to be had for a ready order (D-241, D-264): after the fifth refusal, when staff are
 * told, the customer is offered once to pick the order up or to cancel it with everything back. The
 * courier is looked for meanwhile, and one booked closes the offer; one above the cap that Hey Dovo
 * would absorb has its own question in the offer's place (`offerWaitsFor`). The answer comes through
 * `chooseOverCapOption` (src/courier.ts). All of it behind NO_COURIER_OFFER_ENABLED.
 */

/** How long the customer has to answer (the owner, 2026-12-24). */
const REPLY_MS = 2 * 60 * 60_000;

/** What the wallet's steps and the customer's cancellation say. */
const REASON = "no courier found";

/** The order's open offer: sent, and still ready at the store with no courier booked. */
export function openOffer(deps: Deps, order: OrderRow): CourierTries["offer"] {
  if (!deps.noCourierOffer || !waitsForCourier(order) || order.deliveryId !== undefined) {
    return undefined;
  }
  return courierTries(order)?.offer;
}

/**
 * An over-cap question asked in an offer's place, until `until`: if its courier cannot be booked
 * after all, two hours more are left from then, so that nobody who has just paid the extra is
 * cancelled for the first offer's time. Whatever the flag: the offer may be answered again later.
 */
export function offerWaitsFor(order: OrderRow, until: Date): void {
  const offer = courierTries(order)?.offer;
  if (offer !== undefined) offer.replyBy = new Date(until.getTime() + REPLY_MS).toISOString();
}

/** When an open offer was made, or the over-cap question asked in its place was over. */
export const offeredAt = (offer: { replyBy: string }): number =>
  Date.parse(offer.replyBy) - REPLY_MS;

/** What goes back to the customer's card with `cents` of the order: its share, and the extra paid. */
const toCard = (order: OrderRow, cents: number): number =>
  cardShare(order, cents) + (order.overCap?.extraPaid === true ? order.overCap.extraCents : 0);

/** What the card gets back when the order is cancelled for want of a courier. */
export const everythingBack = (order: OrderRow): number => toCard(order, order.totals.totalCents);

/**
 * After a refusal, in the transaction that counts it: the offer, once per order (kept with the
 * order's tries, which last as long as it is READY, and an order is READY once).
 */
export async function offerIfRefused(
  tx: Tx,
  deps: Deps,
  order: OrderRow,
  tries: CourierTries,
  correlationId: string,
): Promise<void> {
  if (!deps.noCourierOffer || order.deliveryId !== undefined) return;
  if (tries.refusals < REFUSALS_TOLD || tries.offer !== undefined) return;
  const replyBy = new Date(deps.now() + REPLY_MS).toISOString();
  tries.offer = { replyBy };
  await emit(tx, deps.now, orderBookingEvents["delivery.no_courier"], {
    data: {
      orderId: order.id,
      ref: order.ref,
      userId: order.userId,
      pickupRefundCents: toCard(order, order.totals.deliveryFeeCents + order.deliveryFeeTaxCents),
      cancelRefundCents: everythingBack(order),
      replyBy,
    },
    actor: { kind: "system" },
    correlationId,
    key: `${order.id}:no_courier`,
  });
}

/**
 * No courier is wanted any more. One a booking may have booked without the order knowing (its answer
 * lost, or a refusal the sweep would have asked about again) is found by its quote and cancelled,
 * last, as with any order that ends (D-239, src/settle.ts).
 */
function noMoreCourier(order: OrderRow): void {
  if (order.bookingQuoteId !== undefined) {
    order.settlements.push({
      key: `${order.id}:cancel-delivery`,
      kind: "cancel_delivery",
      quoteId: order.bookingQuoteId,
    });
  }
  order.courierPending = false;
  order.bookingQuoteId = undefined;
}

/** "Pickup": the delivery fee, its tax and any extra back; a new code. What the card gets back. */
export async function noCourierPickup(
  tx: Tx,
  deps: Deps,
  order: OrderRow,
  correlationId: string,
): Promise<number> {
  const why = { kind: "no_courier_pickup", reason: REASON, tag: "no-courier-pickup" } as const;
  const extraBack: Settlement[] = giveBackExtra(order, why.kind, why.reason);
  const extraCents = toCard(order, 0);
  const feeCents = await switchToPickup(tx, deps, order, why, correlationId);
  order.settlements.push(...extraBack);
  if (order.overCap !== undefined && extraBack.length > 0) {
    // The order goes on: an extra given back is never charged, nor given back again.
    order.overCap.extraPaid = false;
    order.overCap.extraBack = true;
  }
  noMoreCourier(order);
  return feeCents + extraCents;
}

/**
 * Cancelled for want of a courier: everything back, and Hey Dovo pays the store for the prepared
 * items. What the card gets back.
 */
export async function noCourierCancel(
  tx: Tx,
  deps: Deps,
  order: OrderRow,
  by: "user" | "staff" | "system",
  correlationId: string,
): Promise<number> {
  const refundCents = everythingBack(order);
  order.settlements.push(
    ...giveBack(order, "all", "no_courier", REASON, "no-courier"),
    vendorCompensation(order, "no_courier"),
    ...giveBackExtra(order, "no_courier", REASON),
  );
  noMoreCourier(order);
  await transition(tx, deps.now, order, "CANCELLED", { kind: by }, "no_courier");
  await emit(tx, deps.now, orderBookingEvents["order.cancelled"], {
    data: {
      orderId: order.id,
      ref: order.ref,
      by,
      // agent-orchestrator words a system's cancellation by its reason, and knows this one
      // (its src/updates.ts); one it does not know is told to nobody.
      reason: by === "system" ? "delivery failed" : REASON,
      refundCents,
    },
    actor: by === "user" ? { kind: "user", id: order.userId } : { kind: "system" },
    correlationId,
    key: `${order.id}:cancelled`,
  });
  return refundCents;
}

/**
 * The sweep, for an order still waiting for its courier: once the customer's time to answer is over,
 * the order is cancelled as above. Never while a booking's answer is unknown, since a courier may be
 * on its way: it is asked for again first, under its own key and as often as the sweep asks for any
 * courier, and only Uber's refusal (or an expired quote) lets the order end. True when the time is
 * over: nothing else is then done for the order this pass.
 */
export async function noCourierTimeout(
  deps: Deps,
  order: OrderRow,
  correlationId: string,
): Promise<boolean> {
  const over = (o: OrderRow): boolean => {
    const offer = openOffer(deps, o);
    return offer !== undefined && deps.now() > Date.parse(offer.replyBy);
  };
  if (!over(order)) return false;
  const quoteId = order.bookingQuoteId;
  if (quoteId !== undefined) {
    if (!courierDue(order, deps.now())) return true;
    try {
      await resolveBooking(deps, order.id, correlationId, "never");
    } catch (error) {
      if (!noneBooked(error)) {
        await courierTried(deps, order.id, error, correlationId);
        throw error;
      }
    }
  }
  const ended = await withOrder(deps, SYSTEM, order.id, async (tx, locked) => {
    if (!over(locked)) return false; // answered, booked or cancelled meanwhile
    // Another booking asked for meanwhile: its answer first.
    if (locked.bookingQuoteId !== undefined && locked.bookingQuoteId !== quoteId) return false;
    locked.bookingQuoteId = undefined; // none was booked on it: nothing to look for
    await noCourierCancel(tx, deps, locked, "system", correlationId);
    return true;
  });
  if (ended) await settle(deps, order.id, correlationId);
  return true;
}
