import { orderBookingEvents } from "@heydovo/contracts";

import { emit, SYSTEM, transition } from "./deps";
import type { Deps } from "./deps";
import { cardShare } from "./money";
import { withOrder } from "./orders";
import { giveBack, giveBackExtra, settle } from "./settle";
import type { OrderRow, Tx } from "./store";

/**
 * The hold deadline (the owner, 2026-12-08, option C "Prevent it + alert", D-165; services/
 * order-booking-service/CLAUDE.md "Hold deadline"): an order never runs past the life of the
 * uncaptured card authorisation it holds, or the store would go unpaid and nobody be warned (the
 * wallet's capture answers CONFLICT once Stripe has cancelled it). Bookings are left alone: they are
 * link-only and the wallet charges at once one whose slot ends more than 5 days after payment
 * (D-152); BookingWorkflow must capture the rest before the lapse (docs/PENDING.md).
 */

const MINUTE = 60_000;

/**
 * Stripe cancels an uncaptured online card PaymentIntent 7 days after it was made (a PIN hold on a
 * saved card, or a payment link authorised on our page, D-152). An order still holding one for its
 * own part is cancelled this long after it became CONFIRMED: 6 days, a day before Stripe's 7.
 */
export const HOLD_CANCEL_AFTER_MS = 6 * 24 * 60 * MINUTE;

/**
 * The open states an order holds its own payment in, uncaptured (captured only at COMPLETED, §6),
 * and can still be cancelled from (§5). DELIVERED and COLLECTED complete in the same transaction.
 */
const CANCELLABLE: readonly string[] = [
  "CONFIRMED",
  "ACCEPTED",
  "PREPARING",
  "READY",
  "READY_FOR_PICKUP",
  "COURIER_ASSIGNED",
];
/** Holding too, but past pickup §12 allows no cancellation: ops are told (docs/PENDING.md). */
const PAST_PICKUP: readonly string[] = ["PICKED_UP"];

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
 * The sweep's first look at an open order: past its hold deadline, cancelled with everything given
 * back. True when the deadline has passed (nothing else is then done for the order this pass).
 */
export async function holdDeadline(
  deps: Deps,
  order: OrderRow,
  correlationId: string,
): Promise<boolean> {
  if (!CANCELLABLE.includes(order.status) && !PAST_PICKUP.includes(order.status)) return false;
  const now = deps.now();
  // The draft is made before the order is confirmed: one younger than the deadline is not due, so
  // the status events are read only for the few that may be.
  if (now < order.createdAt.getTime() + HOLD_CANCEL_AFTER_MS) return false;
  if (now < (await heldSince(deps, order)) + HOLD_CANCEL_AFTER_MS) return false;
  const log = deps.logger(correlationId);
  if (!CANCELLABLE.includes(order.status)) {
    log.error("hold deadline", { code: "hold_deadline_not_cancellable", orderId: order.id });
    return true;
  }
  const cancelled = await withOrder(deps, SYSTEM, order.id, async (tx, locked) => {
    // Moved on meanwhile (completed, cancelled): nothing to do.
    if (!CANCELLABLE.includes(locked.status)) return false;
    await cancelAtDeadline(tx, deps, locked, correlationId);
    return true;
  });
  if (cancelled) {
    log.error("hold deadline", { code: "hold_deadline_cancelled", orderId: order.id });
    await settle(deps, order.id, correlationId);
  }
  return true;
}

/**
 * What `order.cancelled` says, as agent-orchestrator names a system cancellation to the customer
 * (its src/updates.ts): the store never accepted it; it was never picked up; the delivery could not
 * be completed. An order the store accepted and never got ready has no wording there yet, so the
 * customer is not texted for it (docs/PENDING.md).
 */
function reasonFor(order: OrderRow): string {
  if (order.status === "CONFIRMED") return "not accepted in time";
  if (order.status === "READY_FOR_PICKUP") return "not picked up in time";
  if (order.status === "READY" || order.status === "COURIER_ASSIGNED") return "delivery failed";
  return "not ready in time";
}

/**
 * Cancels as the system with the whole hold given back (§12's "everything back", as a failed
 * delivery does): the order's own payment (`giveBack(order, "all", …)`: a hold released whole, or a
 * link payment refunded), then the over-cap extra's (authorised after CONFIRMED, so younger than
 * the order's own hold: it goes back with it, before its own 6 days), then the courier cancelled
 * last, as `cancelOrder` orders them. Nothing is kept for prepared items and the vendor is not compensated
 * (the owner to confirm, docs/PENDING.md).
 */
async function cancelAtDeadline(tx: Tx, deps: Deps, order: OrderRow, correlationId: string) {
  const reason = reasonFor(order);
  const extraBack = giveBackExtra(order, "auto_cancelled", reason);
  // What the customer is told: the card's amount (D-159), and the extra paid on top.
  const refundCents =
    cardShare(order, order.totals.totalCents) +
    (extraBack.length > 0 ? (order.overCap?.extraCents ?? 0) : 0);
  order.settlements.push(
    ...giveBack(order, "all", "auto_cancelled", reason, "hold-deadline"),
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
  // The code is good only at the counter (§16; 0029 `orders_pickup_code`).
  order.pickupCodeHash = undefined;
  await transition(tx, deps.now, order, "CANCELLED", { kind: "system" }, "hold_deadline");
  await emit(tx, deps.now, orderBookingEvents["order.cancelled"], {
    data: { orderId: order.id, ref: order.ref, by: "system", reason, refundCents },
    actor: { kind: "system" },
    correlationId,
    key: `${order.id}:cancelled`,
  });
}
