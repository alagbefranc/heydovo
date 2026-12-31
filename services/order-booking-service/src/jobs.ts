import { tellStaff } from "./alerts";
import { autoBookingStep, autoStep } from "./auto";
import { bookCourier, courierDue, overCapTimeout, waitsForCourier } from "./courier";
import { holdDeadline } from "./deadline";
import { finalStep } from "./final";
import { noCourierTimeout } from "./no-courier";
import { SYSTEM, transition } from "./deps";
import type { Deps } from "./deps";
import {
  bookingDeadline,
  completeIfCharged,
  confirmPaid,
  moveBooking,
  releaseBookingSlot,
  settleBooking,
  unchecked,
} from "./bookings";
import { unclaim, withBooking, withOrder } from "./orders";
import type { BookingRow, OrderRow } from "./store";
import { retain } from "./privacy";
import { dueNow, untaken } from "./retry";
import { settle } from "./settle";
import { autoCancel } from "./vendor";

/**
 * The timeouts and retries of `OrderWorkflow` (services/order-booking-service/CLAUDE.md), run by
 * the minute's cron as one sweep: an unconfirmed summary or an unpaid link expires, an order not
 * accepted in time is auto-cancelled with a full refund, a pending courier booking is retried (less
 * and less often, src/courier.ts) until the customer's time to answer the no-courier offer is over
 * (src/no-courier.ts), an over-cap choice past its time is decided (D-037), a wallet step
 * that failed is taken again with its own key (src/retry.ts), staff are told of what stays undone or
 * was refused for good (src/alerts.ts), and an order still holding its card authorisation 6 days after CONFIRMED is
 * cancelled with everything given back (src/deadline.ts; option C, 2026-12-08, D-165). Each step
 * re-checks the order under its lock, so the sweep, an event and a person acting at the same moment
 * still change it once. One order's failure never stops the rest.
 */
const PAGE = 200;
/** Pages per sweep: past this many open orders ops are told (the rest wait a minute). */
const MAX_PAGES = 25;

export async function runDue(deps: Deps, correlationId: string): Promise<void> {
  const log = deps.logger(correlationId);
  const settings = await deps.settings();
  // First, whatever the tries below take: what the last sweep, and people since, left undone.
  await tellStaff(deps, correlationId).catch(() => {
    log.warn("staff alerts failed");
  });
  // Every open order, a page at a time by id, so no order waits behind 200 others for ever.
  let after: string | undefined;
  for (let page = 0; ; page++) {
    if (page === MAX_PAGES) {
      log.error("sweep backlog", { orders: PAGE * MAX_PAGES });
      break;
    }
    const orders = await deps.store.tx(SYSTEM, (tx) => tx.openOrders(PAGE, after));
    for (const order of orders) {
      await step(deps, settings, order, correlationId);
      await autoStep(deps, order, correlationId).catch(() => {
        log.warn("sweep step failed", { orderId: order.id });
      });
    }
    after = orders.at(-1)?.id;
    if (orders.length < PAGE) break;
  }
  await expireBookings(deps, settings, correlationId);
  // After the orders' own steps, so an order closed in this sweep is seen closed (§22).
  try {
    await retain(deps, correlationId);
  } catch {
    log.warn("retention failed");
  }
}

async function step(
  deps: Deps,
  settings: Awaited<ReturnType<Deps["settings"]>>,
  order: OrderRow,
  correlationId: string,
): Promise<void> {
  const log = deps.logger(correlationId);
  const now = deps.now();
  try {
    if (dueNow(order.settlements, now)) await settle(deps, order.id, correlationId);
    // First, so a stalled order never runs past its card authorisation (option C, 2026-12-08).
    if (await holdDeadline(deps, order, correlationId)) return;
    const summaryOver = order.summaryShownAt.getTime() + settings.summaryTtlMin * 60_000;
    const expire =
      ((order.status === "DRAFT" || order.status === "SUMMARY_SHOWN") && now > summaryOver) ||
      (order.status === "AWAITING_PAYMENT" &&
        order.paymentExpiresAt !== undefined &&
        now > order.paymentExpiresAt.getTime());
    const late =
      order.status === "CONFIRMED" &&
      order.acceptDeadline !== undefined &&
      now > order.acceptDeadline.getTime();
    const unclaimed =
      order.status === "READY_FOR_PICKUP" &&
      order.readyAt !== undefined &&
      now > order.readyAt.getTime() + settings.pickupHoldMinutes * 60_000;
    if (unclaimed) {
      await withOrder(deps, SYSTEM, order.id, async (tx, locked) => {
        if (locked.status === "READY_FOR_PICKUP") await unclaim(tx, deps, locked, correlationId);
      });
      await settle(deps, order.id, correlationId);
    } else if (expire || late) {
      await withOrder(deps, SYSTEM, order.id, async (tx, locked) => {
        if (locked.status !== order.status) return;
        // Marked shown again meanwhile (markSummaryShown): it lives on.
        if (!late && now <= locked.summaryShownAt.getTime() + settings.summaryTtlMin * 60_000) {
          if (locked.status === "DRAFT" || locked.status === "SUMMARY_SHOWN") return;
        }
        if (late) await autoCancel(tx, deps, locked, correlationId);
        else await transition(tx, deps.now, locked, "EXPIRED", { kind: "system" });
      });
      if (late) await settle(deps, order.id, correlationId);
    } else if (waitsForCourier(order)) {
      if (await noCourierTimeout(deps, order, correlationId)) return;
      if (courierDue(order, now)) await bookCourier(deps, order.id, correlationId);
    } else if (order.status === "READY" && order.overCap !== undefined) {
      await overCapTimeout(deps, order.id, correlationId);
    }
  } catch {
    log.warn("sweep step failed", { orderId: order.id });
  }
}

/**
 * Each booking the sweep has work on: its wallet steps not taken yet (src/bookings.ts
 * `settleBooking`); a payment not yet checked onto its slot (`confirmPaid`, never behind the flag);
 * D-165's hold deadline (`bookingDeadline`, behind BOOKINGS_LIFECYCLE_ENABLED); and a summary or
 * payment link past its time (§5): EXPIRED, re-checked under the lock (a mark or a payment
 * meanwhile wins), then, after that commit, the slot it holds released at vendor-service on a best
 * effort basis (`releaseBookingSlot`; PR #136 review F15: vendor-service down, it is EXPIRED all the
 * same, the failure logged, and the hold lapses by itself).
 */
async function expireBookings(
  deps: Deps,
  settings: Awaited<ReturnType<Deps["settings"]>>,
  correlationId: string,
): Promise<void> {
  const ttl = settings.summaryTtlMin * 60_000;
  // Never a paid booking (PR #136 review F1): its payment is checked onto the slot, or given back.
  const due = (b: BookingRow, now: number) =>
    unchecked(b) === undefined &&
    (((b.status === "DRAFT" || b.status === "SUMMARY_SHOWN") &&
      now > b.summaryShownAt.getTime() + ttl) ||
      (b.status === "AWAITING_PAYMENT" &&
        b.paymentExpiresAt !== undefined &&
        now > b.paymentExpiresAt.getTime()));
  let after: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const bookings = await deps.store.tx(SYSTEM, (tx) => tx.openBookings(PAGE, after));
    for (const booking of bookings) {
      try {
        if (dueNow(booking.settlements, deps.now())) {
          await settleBooking(deps, booking.id, correlationId);
        } else if (booking.status === "DONE" && !booking.settlements.some(untaken)) {
          // Charged, and the move to COMPLETED lost between two commits (review M1a).
          await completeIfCharged(deps, booking.id, correlationId);
        }
        // A payment not yet confirmed onto its slot: checked again (never gated: payment safety).
        if (unchecked(booking) !== undefined) {
          await confirmPaid(deps, booking.id, correlationId);
          continue;
        }
        if (deps.bookingsLifecycle && (await bookingDeadline(deps, booking, correlationId))) {
          continue;
        }
        // The final price's one reminder and the end of its wait (order-booking C).
        if (deps.bookingsLifecycle && (await finalStep(deps, booking, correlationId))) continue;
        // Staging's seed plumber (D-166 item 10, D-179); nothing anywhere else.
        await autoBookingStep(deps, booking, correlationId);
        if (!due(booking, deps.now())) continue;
        const ended = await withBooking(deps, booking.id, async (tx, locked) => {
          if (!due(locked, deps.now())) return undefined;
          await moveBooking(tx, deps.now, locked, "EXPIRED", "system");
          return locked;
        });
        // After the commit (PR #136 review F15): the expiry never waits on vendor-service.
        if (ended !== undefined) await releaseBookingSlot(deps, ended, correlationId);
      } catch {
        deps.logger(correlationId).warn("sweep step failed", { bookingId: booking.id });
      }
    }
    after = bookings.at(-1)?.id;
    if (bookings.length < PAGE) return;
  }
  deps.logger(correlationId).error("sweep backlog", { bookings: PAGE * MAX_PAGES });
}
