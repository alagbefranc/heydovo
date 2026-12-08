import { orderBookingEvents } from "@heydovo/contracts";

import { resolveBooking, vendorCompensation } from "./courier";
import { emit, SYSTEM, transition } from "./deps";
import type { Deps } from "./deps";
import { cardShare } from "./money";
import { unclaim, withOrder } from "./orders";
import { giveBack, giveBackExtra, settle } from "./settle";
import type { OrderRow, Tx } from "./store";

/**
 * The hold deadline (D-165: the owner, 2026-12-08, option C "Prevent it + alert", then "By fault";
 * services/order-booking-service/CLAUDE.md "Hold deadline"): an order never runs past the life of
 * the uncaptured card authorisation it holds, or the store would go unpaid and nobody be warned
 * (the wallet's capture answers CONFLICT once Stripe has cancelled it). Bookings are left alone:
 * they are link-only and the wallet charges at once one whose slot ends more than 5 days after
 * payment (D-152); BookingWorkflow must capture the rest before the lapse (docs/PENDING.md).
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/**
 * Stripe cancels an uncaptured online card PaymentIntent 7 days after it was made (a PIN hold on a
 * saved card, or a payment link authorised on our page, D-152). An order still holding one for its
 * own part is ended this long after it became CONFIRMED: 6 days, a day before Stripe's 7.
 */
export const HOLD_CANCEL_AFTER_MS = 6 * 24 * 60 * MINUTE;

/**
 * By fault (the owner, 2026-12-08), for the open states an order holds its own payment in,
 * uncaptured (captured only at COMPLETED, §6), and can still be ended from (§5): the store never
 * made it ready (`refund`: everything back, nothing to the store); the store made it ready and the
 * delivery failed (`compensate`: everything back, and Hey Dovo pays the store for the items as the
 * over-cap cancel does); the customer never collected it (`unclaim`: the existing not-collected
 * rule, the items charged and the rest given back). DELIVERED and COLLECTED complete in the
 * transaction that reaches them.
 */
type Route = "refund" | "compensate" | "unclaim";
const ROUTES: Readonly<Record<string, Route>> = {
  CONFIRMED: "refund",
  ACCEPTED: "refund",
  PREPARING: "refund",
  READY: "compensate",
  COURIER_ASSIGNED: "compensate",
  READY_FOR_PICKUP: "unclaim",
};
const routeOf = (status: string): Route | undefined =>
  Object.hasOwn(ROUTES, status) ? ROUTES[status] : undefined;

/**
 * Holding an authorisation the sweep cannot end: past pickup (§12 allows no cancellation), or
 * closed with a charge still to take (a COMPLETED order's capture, the kept part of a CANCELLED or
 * UNCLAIMED one). Only a capture counts: a release or a refund before the charge that lapses gives
 * the money back all the same, and a compensation or a courier's cancel holds no authorisation.
 */
const stuck = (order: OrderRow): boolean =>
  order.status === "PICKED_UP" ||
  (routeOf(order.status) === undefined &&
    order.settlements.some((s) => s.kind === "capture" && s.done !== true));

/**
 * When the order's hold was made, as near as this service knows it: the CONFIRMED status event,
 * which follows the authorisation (a PIN hold is placed just before it; a link is authorised on the
 * page before the wallet's `payment.succeeded`, and only while the order awaits it). With no such
 * event (never expected), the draft's creation, which is earlier still.
 */
async function heldSince(deps: Deps, order: OrderRow): Promise<number> {
  const events = await deps.store.tx(SYSTEM, (tx) => tx.statusEvents("order", order.id));
  return (events.find((e) => e.to === "CONFIRMED")?.at ?? order.createdAt).getTime();
}

/**
 * The sweep's first look at an order it reads (open, or with a wallet step not taken): past its
 * hold deadline, ended by fault; or, when it cannot be ended, ops told. True when the deadline has
 * passed (nothing else is then done for the order this pass). Every log carries a code and the
 * order id only.
 */
export async function holdDeadline(
  deps: Deps,
  order: OrderRow,
  correlationId: string,
): Promise<boolean> {
  const route = routeOf(order.status);
  if (route === undefined && !stuck(order)) return false;
  const now = deps.now();
  // The draft is made before the order is confirmed: one younger than the deadline is not due, so
  // the status events are read only for the few that may be.
  if (now < order.createdAt.getTime() + HOLD_CANCEL_AFTER_MS) return false;
  const deadline = (await heldSince(deps, order)) + HOLD_CANCEL_AFTER_MS;
  if (now < deadline) return false;
  const log = deps.logger(correlationId);
  if (route === undefined) {
    // Once an hour per order, with nothing stored: in the first minute of each hour past its
    // deadline (the sweep runs each minute; a sweep missed in that minute skips that hour's line).
    if ((now - deadline) % HOUR < MINUTE) {
      log.error("hold deadline", { code: "hold_deadline_not_cancellable", orderId: order.id });
    }
    return true;
  }
  if (order.status === "READY" && order.bookingQuoteId !== undefined) {
    // A booking asked and never recorded: asked again under its own key first, so a courier it
    // booked is cancelled with the order. Unknown still: the order is ended all the same (the
    // customer's money first), and ops check the courier.
    await resolveBooking(deps, order.id, correlationId).catch(() => {
      log.error("hold deadline", { code: "hold_deadline_courier_unknown", orderId: order.id });
    });
  }
  let ended: Route | undefined;
  try {
    ended = await withOrder(deps, SYSTEM, order.id, async (tx, locked) => {
      // By the state under the lock: moved on meanwhile (completed, cancelled, picked up), it is
      // no longer this rule's.
      const now = routeOf(locked.status);
      if (now === "unclaim") await unclaim(tx, deps, locked, correlationId);
      else if (now !== undefined) await cancelAtDeadline(tx, deps, locked, now, correlationId);
      return now;
    });
  } catch {
    // Retried by the next sweep, and told each time: the authorisation is running out.
    log.error("hold deadline", { code: "hold_deadline_failed", orderId: order.id });
    return true;
  }
  if (ended !== undefined) {
    const code = ended === "unclaim" ? "hold_deadline_unclaimed" : "hold_deadline_cancelled";
    log.error("hold deadline", { code, orderId: order.id });
    await settle(deps, order.id, correlationId);
  }
  return true;
}

/**
 * What `order.cancelled` says, as agent-orchestrator names a system cancellation to the customer
 * (its src/updates.ts): the store never accepted it; the delivery could not be completed; the
 * store accepted it and never got it ready ("not ready in time", mapped to the template reason
 * `not_ready`: D-165, branch `claude/cancel-not-ready`).
 */
function reasonFor(order: OrderRow): string {
  if (order.status === "CONFIRMED") return "not accepted in time";
  if (order.status === "READY" || order.status === "COURIER_ASSIGNED") return "delivery failed";
  return "not ready in time";
}

/**
 * Cancels as the system with the whole payment given back (§12's "everything back", as a failed
 * delivery does): the order's own (`giveBack(order, "all", …)`: a hold released whole, or a link
 * payment refunded); then, once the store had the order ready, Hey Dovo's payment to the store for
 * the items (`vendorCompensation`, as the over-cap cancel); then the over-cap extra's (authorised
 * after CONFIRMED, so younger than the order's own hold: it goes back with it, before its own 6
 * days); then the courier cancelled last, as `cancelOrder` orders them.
 */
async function cancelAtDeadline(
  tx: Tx,
  deps: Deps,
  order: OrderRow,
  route: "refund" | "compensate",
  correlationId: string,
) {
  const reason = reasonFor(order);
  const extraBack = giveBackExtra(order, "auto_cancelled", reason);
  // What the customer is told: the card's amount (D-159), and the extra paid on top.
  const refundCents =
    cardShare(order, order.totals.totalCents) +
    (extraBack.length > 0 ? (order.overCap?.extraCents ?? 0) : 0);
  order.settlements.push(
    ...giveBack(order, "all", "auto_cancelled", reason, "hold-deadline"),
    ...(route === "compensate" ? [vendorCompensation(order)] : []),
    ...extraBack,
  );
  if (order.deliveryId !== undefined) {
    order.settlements.push({
      key: `${order.id}:cancel-delivery`,
      kind: "cancel_delivery",
      deliveryId: order.deliveryId,
    });
  }
  // Closed: an extra paid after this goes straight back (src/courier.ts `extraPaid`).
  if (order.overCap !== undefined) order.overCap.closed = true;
  order.courierPending = false;
  order.bookingQuoteId = undefined;
  await transition(tx, deps.now, order, "CANCELLED", { kind: "system" }, "hold_deadline");
  await emit(tx, deps.now, orderBookingEvents["order.cancelled"], {
    data: { orderId: order.id, ref: order.ref, by: "system", reason, refundCents },
    actor: { kind: "system" },
    correlationId,
    key: `${order.id}:cancelled`,
  });
}
