import { NO_SHOW_GRACE_MINUTES, orderBookingEvents } from "@heydovo/contracts";
import type { CaptureSplits, orderBookingMethods } from "@heydovo/contracts";
import type { z } from "zod";

import { cancelled, moveBooking, refundAll, releaseBookingSlot, settleBooking } from "./bookings";
import { claimKey, conflict, emit, keyed, recordKey } from "./deps";
import type { Deps } from "./deps";
import { canMove } from "./machine";
import { commissionOf } from "./money";
import { refuse } from "./refuse";
import type { BookingRow } from "./store";
import { envelopeActor, mayWrite, mover, rlsActor } from "./vendor";

/**
 * Order-booking B, the pro's steps (Task 3 item 5; D-166 items 6, 7, 22; D-169 item 2; D-179): on
 * the way, started, the customer's no-show and the pro's own cancel, through the vendor door
 * (`updateBookingStatus`). Each is the vendor's change under its RLS, with the staff member and door
 * on its status event (0029 `status_events_vendor`), its event through the outbox, and the answer
 * kept under its key (rule 9). DONE never comes from here: it follows the final price (C).
 */

type In = z.output<(typeof orderBookingMethods)["updateBookingStatus"]["input"]>;

const MINUTE = 60_000;
/**
 * A pro sets off no earlier than this before the slot, and an arrival before it does not count
 * (PR #148 review M1): so a no-show cannot be claimed days ahead without travelling.
 */
export const SET_OFF_WINDOW_MS = 120 * MINUTE;
/**
 * The booking machine's moves, less DONE (D-166 item 22) and a no-show before the pro set off
 * (item 7): ON_THE_WAY from BOOKED, STARTED from ON_THE_WAY, NO_SHOW from ON_THE_WAY,
 * VENDOR_CANCELLED from BOOKED or ON_THE_WAY.
 */
const allowed = (from: string, to: In["status"]) =>
  to !== "DONE" && canMove("booking", from, to) && (to !== "NO_SHOW" || from === "ON_THE_WAY");

/**
 * The capture lines for a booking's whole call-out total (§3, §6): the pro gets the call-out less
 * commission and remits its tax (as a store does its items' tax); Hey Dovo keeps the service fee.
 */
export function bookingSplits(b: BookingRow): z.input<typeof CaptureSplits> {
  const t = b.totals;
  return {
    vendorId: b.vendorId,
    itemsSubtotalCents: t.itemsSubtotalCents,
    vendorCollectedTaxCents: t.itemsTaxCents,
    platformRemittedItemsTaxCents: 0,
    commissionBps: b.commissionBps,
    commissionCents: commissionOf(t.itemsSubtotalCents, b.commissionBps),
    serviceFeeCents: t.serviceFeeCents,
    feesTaxCents: t.feesTaxCents,
    deliveryFeeShownCents: 0,
  };
}

export const updateBookingStatus = (deps: Deps, input: In, correlationId: string) =>
  proStep(deps, input, correlationId);

/** The step itself; `etaAt` only from staging's auto-advance (the contract's input has no ETA). */
export async function proStep(deps: Deps, input: In, correlationId: string, etaAt?: Date) {
  // BOOKINGS_LIFECYCLE_ENABLED off: as a booking's cancel, NOT_FOUND before anything is read.
  if (!deps.bookingsLifecycle) throw refuse("NOT_FOUND");
  const { actor } = input;
  mayWrite(actor);
  // A no-show keeps the customer's money and a cancel gives it all back: the portal only until a
  // one-tap link with its token exists for them (D-074; PR #148 review M2, L3).
  if (
    (input.status === "NO_SHOW" || input.status === "VENDOR_CANCELLED") &&
    actor.via !== "portal"
  ) {
    throw refuse("FORBIDDEN");
  }
  const noShow = input.noShow;
  if (input.status === "NO_SHOW" && noShow === undefined) throw refuse("VALIDATION_FAILED");
  let done: BookingRow | undefined;
  const out = await keyed(deps, rlsActor(actor), "updateBookingStatus", input, (k) =>
    deps.store.tx(
      rlsActor(actor),
      async (tx) => {
        await claimKey(tx, k);
        const found = await tx.bookingByRef(input.ref);
        if (found?.vendorId !== actor.vendorId) throw refuse("NOT_FOUND");
        const booking = await tx.booking(found.id, true);
        if (booking === undefined) throw refuse("NOT_FOUND");
        if (!allowed(booking.status, input.status)) {
          return conflict(tx, booking, "booking");
        }
        const now = deps.now();
        const event = { actor: envelopeActor(actor), correlationId };
        const ids = { bookingId: booking.id, ref: booking.ref };
        const slotStart = booking.slotStart.getTime();
        if (input.status === "ON_THE_WAY" && now < slotStart - SET_OFF_WINDOW_MS) {
          return conflict(tx, booking, "booking");
        }
        if (input.status === "NO_SHOW" && noShow !== undefined) {
          // The pro's arrival lies between setting off (and the window's start) and now.
          const events = await tx.statusEvents("booking", booking.id);
          const setOff =
            events
              .filter((e) => e.to === "ON_THE_WAY")
              .at(-1)
              ?.at.getTime() ?? now;
          const arrivedAt = Date.parse(noShow.arrivedAt);
          if (arrivedAt > now || arrivedAt < Math.max(setOff, slotStart - SET_OFF_WINDOW_MS)) {
            throw refuse("VALIDATION_FAILED");
          }
          // The customer has the grace from the slot's start, or from a late pro's arrival.
          const graceEndsAt = Math.max(slotStart, arrivedAt) + NO_SHOW_GRACE_MINUTES * MINUTE;
          if (now < graceEndsAt) return conflict(tx, booking, "booking");
          await moveBooking(tx, deps.now, booking, "NO_SHOW", mover(actor));
          // D-166 item 6: nothing back; the whole total charged, split by `bookingSplits`.
          booking.settlements.push({
            key: `${booking.id}:capture`,
            kind: "capture",
            holdId: booking.holdId,
            part: "order",
            splits: bookingSplits(booking),
          });
          await emit(tx, deps.now, orderBookingEvents["booking.no_show"], {
            data: {
              ...ids,
              by: "user",
              arrivedAt: new Date(arrivedAt).toISOString(),
              graceEndsAt: new Date(graceEndsAt).toISOString(),
            },
            ...event,
            key: `${booking.id}:no_show`,
          });
          done = booking;
        } else if (input.status === "VENDOR_CANCELLED") {
          const reason = "the pro cancelled";
          refundAll(booking, "vendor_declined", reason);
          await moveBooking(tx, deps.now, booking, "VENDOR_CANCELLED", mover(actor));
          await cancelled(
            tx,
            deps,
            booking,
            { by: "vendor", reason, refundCents: booking.totals.totalCents, late: false },
            correlationId,
            event.actor,
          );
          done = booking;
        } else if (input.status === "ON_THE_WAY") {
          await moveBooking(tx, deps.now, booking, "ON_THE_WAY", mover(actor));
          await emit(tx, deps.now, orderBookingEvents["booking.on_the_way"], {
            data: { ...ids, ...(etaAt === undefined ? {} : { etaAt: etaAt.toISOString() }) },
            ...event,
            key: `${booking.id}:on_the_way`,
          });
        } else {
          await moveBooking(tx, deps.now, booking, "STARTED", mover(actor));
          await emit(tx, deps.now, orderBookingEvents["booking.started"], {
            data: ids,
            ...event,
            key: `${booking.id}:started`,
          });
        }
        await tx.saveBooking(booking);
        return recordKey(tx, k, { ref: booking.ref, status: booking.status });
      },
      "write",
    ),
  );
  // After commit: the money (a failure is retried by the sweep), then the pro's slot freed.
  if (done !== undefined) {
    await settleBooking(deps, done.id, correlationId);
    if (done.status === "VENDOR_CANCELLED") await releaseBookingSlot(deps, done, correlationId);
  }
  return out;
}
