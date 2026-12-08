import { privacyEvents } from "@heydovo/contracts";
import type { Envelope, userServiceEvents } from "@heydovo/contracts";
import type { z } from "zod";

import { closedBooking } from "./bookings";
import { emit, machineOf, Replay, SYSTEM, SYSTEM_ACTOR } from "./deps";
import type { Deps } from "./deps";
import { MACHINES } from "./machine";
import type { BookingRow, OrderRow, Tx } from "./store";

/**
 * Erasure and retention (docs/ALGORITHMS.md §22; docs/overnight/step-13-decisions.md).
 * - `user.closed`: every order of the user gets `eraseAfter` = closing + ERASE_AFTER_DAYS.
 *   `privacy.erasure_completed` is answered only once no drop-off snapshot of the user is left
 *   (at once when there is none; otherwise by the sweep that erases the last one), so user-service
 *   never records an erasure that has not happened (decision 7, revised after review). The order,
 *   its amounts and its status history stay under the user id (financial records, 7 years).
 * - The sweep erases the drop-off snapshot (the address, its name and instructions) of an order
 *   past its `eraseAfter` once it is closed and its last change is ERASE_AFTER_DAYS old; an order
 *   not yet there has `eraseAfter` moved to that day, so it is not read again before.
 * - Keyed answers (`orders.idempotency`) go after KEYED_RETENTION_DAYS. Since D-164 none holds a PIN
 *   or pay link (a live bearer token); an answer of a confirm method stored before it with one goes
 *   once LINK_ANSWER_MINUTES old, past the life of every such link (31 minutes at most: a checkout-mode Stripe session, D-087).
 * - A booking's snapshot (the address, the customer's notes and photo keys) is erased the same way
 *   (D-173): `user.closed` sets its `eraseAfter`, and the sweep erases it once the booking is closed
 *   and its last change ERASE_AFTER_DAYS old. The answer waits for every order's and booking's.
 * Logs carry counts only, never a user id, an address or a link.
 */

/** The dispute and chargeback windows together [CONFIRM with the lawyer]: card networks allow 120. */
export const ERASE_AFTER_DAYS = 120;
export const KEYED_RETENTION_DAYS = 30;
/** D-164: an answer stored before it with a link goes once this old (every such link is dead). */
export const LINK_ANSWER_MINUTES = 35;
const DAY = 86_400_000;
const MINUTE = 60_000;
const BATCH = 200;

type Closed = z.output<(typeof userServiceEvents)["user.closed"]["data"]>;

export async function onUserClosed(deps: Deps, data: Closed, event: Envelope): Promise<void> {
  const closedAt = Math.max(Date.parse(data.closedAt), deps.now());
  const eraseAfter = new Date(closedAt + ERASE_AFTER_DAYS * DAY);
  await deps.store.tx(
    SYSTEM,
    async (tx) => {
      // The event's id commits with the change: a redelivery after a crash is a duplicate.
      if (!(await tx.recordEvent(event.id))) throw new Replay(undefined);
      let left = false;
      for (const order of await tx.userOrders(data.userId)) {
        const locked = await tx.order(order.id, true);
        if (locked === undefined) continue;
        if (locked.dropoff !== undefined) left = true;
        // The card a summary named (brand, last 4, the Vault's id) goes at once: it is needed only
        // until the YES, and the payment records are the wallet's (§22; step 6).
        const card = locked.savedCard !== undefined;
        locked.savedCard = undefined;
        if (locked.eraseAfter !== undefined) {
          if (card) await tx.saveOrder(locked);
          continue;
        }
        locked.eraseAfter = eraseAfter;
        await tx.saveOrder(locked);
      }
      for (const booking of await tx.userBookings(data.userId)) {
        const locked = await tx.booking(booking.id, true);
        if (locked === undefined) continue;
        if (snapshot(locked)) left = true;
        if (locked.eraseAfter !== undefined) continue;
        locked.eraseAfter = eraseAfter;
        await tx.saveBooking(locked);
      }
      if (!left) await answer(tx, deps, data.userId, event.correlationId);
    },
    "write",
  );
}

/** `privacy.erasure_completed`, once per user (the outbox key). */
async function answer(tx: Tx, deps: Deps, userId: string, correlationId: string) {
  await emit(tx, deps.now, privacyEvents["privacy.erasure_completed"], {
    data: { userId, service: "order-booking-service" },
    actor: SYSTEM_ACTOR,
    correlationId,
    key: `${userId}:erasure_completed`,
  });
}

const closed = (order: OrderRow): boolean =>
  (MACHINES[machineOf(order)][order.status] ?? []).length === 0;

const snapshot = (b: BookingRow): boolean =>
  b.address !== undefined || b.notes !== undefined || b.photoKeys.length > 0;

/** Whether no order's drop-off and no booking's snapshot of the user is left but `except`'s. */
async function nothingLeft(tx: Tx, userId: string, except: string): Promise<boolean> {
  const orders = await tx.userOrders(userId);
  if (orders.some((o) => o.id !== except && o.dropoff !== undefined)) return false;
  const bookings = await tx.userBookings(userId);
  return !bookings.some((b) => b.id !== except && snapshot(b));
}

/** One bounded pass of erasure and retention; run by the minute's sweep. */
export async function retain(deps: Deps, correlationId: string): Promise<void> {
  const now = deps.now();
  const { erased, deferred } = await deps.store.tx(
    SYSTEM,
    async (tx) => {
      let erased = 0;
      let deferred = 0;
      for (const order of await tx.ordersToErase(new Date(now), BATCH)) {
        const locked = await tx.order(order.id, true);
        if (locked === undefined) continue;
        const aged = locked.updatedAt.getTime() + ERASE_AFTER_DAYS * DAY;
        if (closed(locked) && aged <= now) {
          locked.dropoff = undefined;
          erased += 1;
          await tx.saveOrder(locked);
          // The user's last snapshot gone: the erasure is complete (§22).
          if (await nothingLeft(tx, locked.userId, locked.id)) {
            await answer(tx, deps, locked.userId, correlationId);
          }
          continue;
        }
        locked.eraseAfter = new Date(Math.max(aged, now + DAY));
        deferred += 1;
        await tx.saveOrder(locked);
      }
      // BOOKINGS_LIFECYCLE_ENABLED off: no booking's snapshot is erased, so a customer with one is
      // never answered erased (as before the flag; D-173).
      const bookings = deps.bookingsLifecycle ? await tx.bookingsToErase(new Date(now), BATCH) : [];
      for (const booking of bookings) {
        const locked = await tx.booking(booking.id, true);
        if (locked === undefined) continue;
        const aged = locked.updatedAt.getTime() + ERASE_AFTER_DAYS * DAY;
        if (closedBooking(locked) && aged <= now) {
          locked.address = undefined;
          locked.notes = undefined;
          locked.photoKeys = [];
          erased += 1;
          await tx.saveBooking(locked);
          if (await nothingLeft(tx, locked.userId, locked.id)) {
            await answer(tx, deps, locked.userId, correlationId);
          }
          continue;
        }
        locked.eraseAfter = new Date(Math.max(aged, now + DAY));
        deferred += 1;
        await tx.saveBooking(locked);
      }
      return { erased, deferred };
    },
    "write",
  );
  const keyed = await deps.store.tx(
    SYSTEM,
    (tx) => tx.deleteKeyedBefore(new Date(now - KEYED_RETENTION_DAYS * DAY), 1000),
    "write",
  );
  const linkAnswers = await deps.store.tx(
    SYSTEM,
    (tx) => tx.deleteLinkAnswersBefore(new Date(now - LINK_ANSWER_MINUTES * MINUTE), 1000),
    "write",
  );
  if (erased + deferred + keyed + linkAnswers > 0) {
    deps.logger(correlationId).info("retention", { erased, deferred, keyed, linkAnswers });
  }
}
