import { orderBookingEvents } from "@heydovo/contracts";
import type { BookingDraft, orderBookingMethods, RefundReasonKind } from "@heydovo/contracts";
import type { z } from "zod";

import { HOLD_CANCEL_AFTER_MS } from "./deadline";
import { claimKey, conflict, emit, keyed, recordKey, remoteCode, SYSTEM } from "./deps";
import { differencePayment, endCalloutOnly } from "./final";
import type { Deps, EnvelopeActor, Key, Mover } from "./deps";
import { linkKey, underLease } from "./lease";
import { uuidv7 } from "./lib/ids";
import { MACHINES, move } from "./machine";
import { priceOrder } from "./money";
import {
  mapRemote,
  markedShown,
  paymentLinks,
  recordLinks,
  replayLinks,
  userActor,
  withBooking,
} from "./orders";
import type { AwaitingPayment } from "./orders";
import { refuse } from "./refuse";
import { answered, untaken } from "./retry";
import { holdBack, refusedForGood, withSteps } from "./settle";
import type { BookingRow, Settlement, StatusEventRow, Tx } from "./store";
import { bookingSummaryHash } from "./summary";

/**
 * Trades bookings (D-138 item 2; docs/ALGORITHMS.md §3–5). `createBookingDraft` prices the
 * call-out fee (the emergency one for an emergency, when the trade set one) with the tax rates of
 * the customer's address, plus the service fee (§3: no delivery fee for trades), and shows the
 * summary. The service, its fee and whether its trade is approved come from catalogue-quotes'
 * `getService`; the trade from vendor-service (approved, a service vendor); the slot must be one of
 * the trade's free slots (`getAvailability`); it is held at confirmation (`holdSlot`).
 */

type In = z.output<(typeof orderBookingMethods)["createBookingDraft"]["input"]>;
type Out = z.input<typeof BookingDraft>;

const MINUTE = 60_000;
/** The call-out fee's tax category in the rate table (TAX_RATES_UNCONFIRMED, D-138 item 1). */
export const CALLOUT_TAX_CATEGORY = "trade_service";

/** A remote refusal mapped to one of this method's codes; anything else is UNAVAILABLE. */
const mapped = (map: Record<string, string>) => (error: unknown) => mapRemote(error, map);
/** messaging-gateway's inbound photo key only (as catalogue-quotes' quotes), never another object. */
const PHOTO_KEY = /^inbound\/[A-Za-z0-9_-]{1,128}\/\d$/;

/** Inserts the booking under a short ref no other booking holds: B, then 4 digits (5, then 6). */
async function insertWithRef(tx: Tx, booking: BookingRow): Promise<void> {
  for (let digits = 4; digits <= 6; digits++) {
    for (let attempt = 0; attempt < 8; attempt++) {
      const n = crypto.getRandomValues(new Uint32Array(1))[0] ?? 0;
      booking.ref = "B" + String(n % 10 ** digits).padStart(digits, "0");
      if (await tx.insertBooking(booking)) return;
    }
  }
  throw new Error("no free booking ref");
}

/**
 * A booking is paid by payment link only for now: a PIN hold for a booking has no `pin.verified`
 * path yet (docs/PENDING.md), so a PIN link would leave the customer with nothing happening.
 */
const linkOnly = (totalCents: number) => ({ walletCents: 0, linkCents: totalCents });

export async function createBookingDraft(
  deps: Deps,
  input: In,
  correlationId: string,
): Promise<Out> {
  // BOOKINGS_LIFECYCLE_ENABLED off (PR #136 follow-up N2, D-173): no new booking, since one could
  // be paid but never cancelled. UNAVAILABLE, the answer any method may give (NOT_FOUND, `cancel`'s,
  // is not one of this method's codes).
  if (!deps.bookingsLifecycle) throw refuse("UNAVAILABLE");
  // A quoted job is not built: order-booking cannot read quotes yet, so a quote id would be kept
  // unchecked while only the call-out fee is priced (docs/PENDING.md).
  if (input.quoteId !== undefined) throw refuse("VALIDATION_FAILED");
  if (Date.parse(input.slotEnd) <= Date.parse(input.slotStart)) throw refuse("VALIDATION_FAILED");
  if (input.photoKeys?.some((key) => !PHOTO_KEY.test(key))) throw refuse("VALIDATION_FAILED");
  return keyed(deps, userActor(input.userId), "createBookingDraft", input, async (k) => {
    const call = { correlationId };
    const service = await deps.clients.catalogue
      .getService({ serviceId: input.serviceId }, call)
      .catch(mapped({ NOT_FOUND: "VENDOR_CLOSED" }));
    if (service.vendorId !== input.vendorId || !service.vendorApproved) {
      throw refuse("VENDOR_CLOSED");
    }
    const vendor = await deps.clients.vendors
      .getVendor({ vendorId: input.vendorId }, call)
      .catch(mapped({ NOT_FOUND: "VENDOR_CLOSED" }));
    if (vendor.status !== "approved" || vendor.kind !== "service") throw refuse("VENDOR_CLOSED");

    const address = await deps.clients.users
      .getDeliveryAddress({ userId: input.userId, addressId: input.addressId }, call)
      .catch(mapped({ NOT_FOUND: "NOT_SERVED" }));

    // Only one of the trade's free slots, exactly, and not one already started.
    const now = deps.now();
    if (Date.parse(input.slotStart) <= now) throw refuse("SLOT_TAKEN");
    const { slots } = await deps.clients.vendors
      .getAvailability(
        { vendorId: input.vendorId, range: { from: input.slotStart, to: input.slotEnd } },
        call,
      )
      .catch(mapped({ NOT_FOUND: "VENDOR_CLOSED", VALIDATION_FAILED: "SLOT_TAKEN" }));
    const free = slots.some(
      (s) =>
        Date.parse(s.startsAt) === Date.parse(input.slotStart) &&
        Date.parse(s.endsAt) === Date.parse(input.slotEnd),
    );
    if (!free) throw refuse("SLOT_TAKEN");

    const settings = await deps.settings();
    const calloutFeeCents = input.emergency
      ? (service.emergencyCalloutFeeCents ?? service.calloutFeeCents)
      : service.calloutFeeCents;
    const rates = await deps.taxRates(address.province);
    const { totals } = priceOrder({
      lines: [{ unitPriceCents: calloutFeeCents, qty: 1, taxCategory: CALLOUT_TAX_CATEGORY }],
      deliveryFeeCents: 0,
      serviceFeeCents: settings.serviceFeeCents,
      rates,
    });
    const paymentPlan = linkOnly(totals.totalCents);
    const summaryHash = await bookingSummaryHash({
      vendorId: input.vendorId,
      serviceId: input.serviceId,
      slotStart: new Date(input.slotStart).toISOString(),
      slotEnd: new Date(input.slotEnd).toISOString(),
      emergency: input.emergency,
      addressId: input.addressId,
      calloutFeeCents,
      serviceFeeCents: totals.serviceFeeCents,
      taxCents: totals.taxCents,
      totalCents: totals.totalCents,
      paymentPlan,
    });

    const booking: BookingRow = {
      id: uuidv7(now),
      ref: "",
      userId: input.userId,
      vendorId: input.vendorId,
      vendorName: vendor.displayName,
      serviceId: input.serviceId,
      serviceName: service.name,
      slotStart: new Date(input.slotStart),
      slotEnd: new Date(input.slotEnd),
      emergency: input.emergency,
      addressId: input.addressId,
      address,
      notes: input.notes,
      photoKeys: input.photoKeys ?? [],
      settlements: [],
      status: "DRAFT",
      calloutFeeCents,
      totals,
      commissionBps: vendor.commissionBpsOverride ?? settings.commissionBps.trades,
      province: address.province,
      summaryHash,
      summaryShownAt: new Date(now),
      paymentPlan,
      idempotencyKey: input.idempotencyKey,
      correlationId,
      createdAt: new Date(now),
      updatedAt: new Date(now),
    };
    return deps.store.tx(
      userActor(input.userId),
      async (tx) => {
        await claimKey(tx, k);
        // The summary goes to the customer with this answer: DRAFT, then SUMMARY_SHOWN.
        booking.status = move("booking", "DRAFT", "SUMMARY_SHOWN");
        await insertWithRef(tx, booking);
        for (const [from, to] of [
          [null, "DRAFT"],
          ["DRAFT", "SUMMARY_SHOWN"],
        ] as const) {
          await tx.addStatusEvent({
            refType: "booking",
            refId: booking.id,
            from,
            to,
            actorKind: "user",
            at: new Date(now),
          });
        }
        const out: Out = {
          draftId: booking.id,
          ref: booking.ref,
          status: "SUMMARY_SHOWN",
          vendorId: booking.vendorId,
          vendorName: booking.vendorName,
          serviceName: booking.serviceName,
          slotStart: booking.slotStart.toISOString(),
          slotEnd: booking.slotEnd.toISOString(),
          emergency: booking.emergency,
          calloutFeeCents,
          totals,
          paymentPlan,
          summaryHash,
          summaryExpiresAt: new Date(now + settings.summaryTtlMin * MINUTE).toISOString(),
        };
        return recordKey(tx, k, out);
      },
      "write",
    );
  });
}

/** A booking's status change, recorded in its history (the booking machine, src/machine.ts). */
export async function moveBooking(
  tx: Tx,
  now: () => number,
  booking: BookingRow,
  to: string,
  by: StatusEventRow["actorKind"] | Mover,
  reason?: string,
): Promise<void> {
  const from = booking.status;
  booking.status = move("booking", from, to);
  booking.updatedAt = new Date(now());
  // A vendor's change carries its staff member and door (0029 `status_events_vendor`).
  const mover: Mover = typeof by === "string" ? { kind: by } : by;
  await tx.addStatusEvent({
    refType: "booking",
    refId: booking.id,
    from,
    to,
    actorKind: mover.kind,
    staffId: mover.staffId,
    via: mover.via,
    reason,
    at: new Date(now()),
  });
}

/**
 * The YES to a booking's summary (§4): the hash must be the booking's, shown less than
 * `summaryTtlMin` ago (on the agent's door, marked shown), and the payment plan unchanged (a PIN
 * reset since changes it: SUMMARY_CHANGED). Then the slot is held at vendor-service (`holdSlot`;
 * taken meanwhile: SLOT_TAKEN) and the PIN or payment link made, as for an order. The customer pays
 * exactly the summary's total; the call-out fee is not priced again.
 */
export async function requestBookingConfirmation(
  deps: Deps,
  input: z.output<(typeof orderBookingMethods)["requestBookingConfirmation"]["input"]>,
  correlationId: string,
  door: { markedOnly?: boolean } = {},
): Promise<AwaitingPayment> {
  // Flag off (N2): no booking is paid for, a repeat's link included; as `createBookingDraft`.
  if (!deps.bookingsLifecycle) throw refuse("UNAVAILABLE");
  // A repeat (D-164): the link of the booking still awaiting this summary's payment, minted
  // again with the slot's end as the first call sent it; the slot is not held again.
  const replay = replayLinks(deps, correlationId, async () => {
    const booking = await deps.store.tx(SYSTEM, (tx) => tx.booking(input.draftId));
    if (booking === undefined) throw refuse("NOT_FOUND");
    if (
      booking.status !== "AWAITING_PAYMENT" ||
      booking.summaryHash !== input.summaryHash ||
      (booking.paymentExpiresAt?.getTime() ?? 0) <= deps.now()
    ) {
      throw refuse("INVALID_TRANSITION");
    }
    return {
      ref: booking,
      plan: booking.paymentPlan,
      hash: booking.summaryHash,
      part: "order",
      refType: "booking",
    };
  });
  return keyed(
    deps,
    SYSTEM,
    "requestBookingConfirmation",
    input,
    async (k) => {
      const settings = await deps.settings();
      const ttl = settings.summaryTtlMin * MINUTE;
      const check = (b: BookingRow | undefined): BookingRow => {
        if (b === undefined) throw refuse("NOT_FOUND");
        if (b.status !== "SUMMARY_SHOWN") throw refuse("INVALID_TRANSITION");
        if (
          b.summaryHash !== input.summaryHash ||
          deps.now() > b.summaryShownAt.getTime() + ttl ||
          (door.markedOnly === true && !markedShown(b))
        ) {
          throw refuse("SUMMARY_CHANGED");
        }
        return b;
      };
      const booking = check(await deps.store.tx(SYSTEM, (tx) => tx.booking(input.draftId)));
      // Link only (below); a draft priced otherwise is not confirmed.
      if (booking.paymentPlan.walletCents !== 0) throw refuse("SUMMARY_CHANGED");
      // Held under this YES's own key (PR #133 review F1, D-173): a later YES, after this one
      // failed, holds again and so extends the hold, never replaying this answer.
      const held = await holdSlot(deps, booking, correlationId).catch(
        mapped({
          SLOT_TAKEN: "SLOT_TAKEN",
          // The slot has started since the draft: no longer bookable.
          VALIDATION_FAILED: "SLOT_TAKEN",
          NOT_FOUND: "VENDOR_CLOSED",
          VENDOR_CLOSED: "VENDOR_CLOSED",
        }),
      );
      // Kept at once (PR #136 review F13): if this YES fails from here on, the booking's end (the
      // summary's expiry) still frees the slot it holds.
      await withBooking(deps, booking.id, (_tx, locked) => {
        if (locked.status === "SUMMARY_SHOWN") locked.slotId = held.slotId;
      });
      // The link's mint lease (D-164 amended) from before the mint until the answer is recorded;
      // under it, the booking must still be waiting for this summary's first answer.
      const lease = {
        link: linkKey(booking.id, "order", booking.summaryHash),
        first: async (tx: Tx) => {
          const now = await tx.booking(booking.id);
          if (now?.status !== "SUMMARY_SHOWN") throw refuse("INVALID_TRANSITION");
          if (now.summaryHash !== booking.summaryHash) throw refuse("SUMMARY_CHANGED");
        },
      };
      return underLease(deps, k, lease, async () => {
        const links = await paymentLinks(
          deps,
          booking,
          booking.paymentPlan,
          booking.summaryHash,
          "order",
          correlationId,
          "booking",
          async () => {
            const ended = await withBooking(deps, booking.id, async (tx, locked) => {
              // Only the summary whose link it was, if nothing moved it meanwhile.
              if (locked.status !== "SUMMARY_SHOWN" || locked.summaryHash !== booking.summaryHash) {
                return undefined;
              }
              locked.slotId = held.slotId;
              await moveBooking(tx, deps.now, locked, "EXPIRED", "system", "link_expired");
              return locked;
            });
            if (ended !== undefined) await releaseBookingSlot(deps, ended, correlationId);
          },
        );
        return withBooking(
          deps,
          booking.id,
          async (tx, locked) => {
            check(locked);
            locked.slotId = held.slotId;
            locked.paymentExpiresAt = new Date(links.expiresAt);
            await moveBooking(tx, deps.now, locked, "AWAITING_PAYMENT", "user");
            return recordLinks(tx, k, {
              status: "AWAITING_PAYMENT" as const,
              paymentPlan: locked.paymentPlan,
              ...links,
            });
          },
          k,
        );
      });
    },
    replay,
  );
}

/**
 * Holds the booking's slot at vendor-service under a key of its own for this attempt (PR #133
 * review F1, D-173): each call holds again, so a later YES or the check before BOOKED extends the
 * hold, and a hold since released is never answered "held" from a stored reply. vendor-service
 * holds a slot that is free, or held by this same booking, and refuses one another booking holds
 * or booked (SLOT_TAKEN) or that has started (VALIDATION_FAILED).
 */
function holdSlot(deps: Deps, booking: BookingRow, correlationId: string) {
  return deps.clients.vendors.holdSlot(
    {
      vendorId: booking.vendorId,
      startsAt: booking.slotStart.toISOString(),
      endsAt: booking.slotEnd.toISOString(),
      bookingId: booking.id,
      idempotencyKey: `${booking.id}:slot:${uuidv7(deps.now())}`,
    },
    { correlationId, retry: "same-key-once" },
  );
}

/**
 * Frees the slot of a booking that has ended unpaid (EXPIRED; PR #133 review F8, D-173), naming
 * the booking, so a slot since held or booked by another booking is never freed (vendor-service
 * answers NOT_FOUND, benign here). Called only after the change that ended the booking committed
 * (PR #136 review F15), so the booking's end never waits on vendor-service, and under a key of its
 * own each attempt (F14), so a release is never answered from an earlier one's stored reply. A
 * failure is logged and left: the hold lapses at vendor-service by itself (35 minutes). A cancel
 * and the hold deadline's cancel call it too, after their commit (follow-up N1), besides
 * `booking.cancelled`, which frees the slot through vendor-service's consumer, so a slot is freed
 * even if that event dead-letters.
 */
export async function releaseBookingSlot(
  deps: Deps,
  booking: BookingRow,
  correlationId: string,
): Promise<void> {
  if (booking.slotId === undefined) return;
  try {
    await deps.clients.vendors.releaseSlot(
      {
        slotId: booking.slotId,
        bookingId: booking.id,
        idempotencyKey: `${booking.id}:release:${uuidv7(deps.now())}`,
      },
      { correlationId, retry: "same-key-once" },
    );
  } catch (error) {
    const code = remoteCode(error);
    if (code === "NOT_FOUND") return;
    deps.logger(correlationId).warn("slot release failed", {
      bookingId: booking.id,
      code: code ?? "unknown",
    });
  }
}

/** Before payment: ended with nothing to give back. */
const UNPAID = ["DRAFT", "SUMMARY_SHOWN", "AWAITING_PAYMENT"];
/** Ended before it was ever paid (a cancel before payment is CANCELLED with no refund). */
const ENDED_UNPAID = ["EXPIRED", "FAILED", "CANCELLED"];
/** The ends a booking reaches straight from AWAITING_PAYMENT (src/machine.ts), its payment back. */
const ENDED_FROM_AWAITING = ["EXPIRED", "FAILED", "CANCELLED"];
/** Paid, and the pro not started: the states a cancel ends with money back or kept (§12). */
const PAID = ["BOOKED", "ON_THE_WAY"];

/**
 * The booking's whole payment back (link only: its total). One key per booking: it is paid once
 * (the wallet takes one payment per part), so whichever path gives it back first is the only one
 * (a cancel, the slot lost, the hold deadline, money after it ended), and the wallet refunds a
 * charge or voids an authorisation alike (`refund`, D-152).
 */
export function refundAll(
  booking: BookingRow,
  reasonKind: z.infer<typeof RefundReasonKind>,
  reason: string,
) {
  const key = `${booking.id}:refund`;
  if (booking.settlements.some((s) => s.key === key)) return;
  booking.settlements.push({
    key,
    kind: "refund",
    amountCents: booking.totals.totalCents,
    reasonKind,
    reason,
  });
}

/** `booking.cancelled`, which tells the customer and frees the slot at vendor-service. */
export async function cancelled(
  tx: Tx,
  deps: Deps,
  booking: BookingRow,
  data: {
    by: "user" | "vendor" | "staff" | "system";
    reason: string;
    refundCents: number;
    late: boolean;
  },
  correlationId: string,
  actor: EnvelopeActor = { kind: data.by === "user" ? "user" : "system" },
) {
  await emit(tx, deps.now, orderBookingEvents["booking.cancelled"], {
    data: { bookingId: booking.id, ref: booking.ref, ...data },
    actor,
    correlationId,
    key: `${booking.id}:cancelled`,
  });
}

/** The paid-but-unchecked marker's key (one per booking: it is paid once). */
const paidKey = (booking: BookingRow) => `${booking.id}:paid`;

/** The payment that arrived and is not yet confirmed onto its slot, if any (PR #136 review F1). */
export const unchecked = (booking: BookingRow) =>
  booking.settlements.find(
    (s): s is Extract<Settlement, { kind: "slot_check" }> =>
      s.kind === "slot_check" && s.done !== true,
  );

/**
 * Paid (the link's `payment.succeeded`, or its `hold.created`). The payment is recorded first, in
 * its own commit with the event's id (PR #136 review F1): a `slot_check` marker under
 * `{bookingId}:paid` with the amount and when, so a paid booking is never lost to an outage and
 * never expired (the sweep skips it for expiry and runs the check again). Then `confirmPaid` checks
 * the slot. Money for a booking that ended before it was paid (expired, failed, cancelled) is given
 * back (design doc A). Money that does not match (another user, another amount) is logged as an
 * error for ops, never refunded from here.
 */
export async function bookingPaid(
  deps: Deps,
  bookingId: string,
  userId: string,
  amountCents: number,
  holdId: string | undefined,
  event: { id: string; correlationId: string },
): Promise<void> {
  const next = await withBooking(
    deps,
    bookingId,
    (tx, booking) => {
      const plan = booking.paymentPlan;
      // The difference of an approved higher price (order-booking C), told from the call-out's own
      // payment by its amount and, for its hold, an id other than the call-out's.
      const extra = differencePayment(booking, userId, amountCents, holdId);
      if (extra !== undefined) return extra(tx, deps, event.correlationId);
      if (booking.userId !== userId || amountCents !== plan.linkCents + plan.walletCents) {
        deps.logger(event.correlationId).error("unmatched payment", {
          bookingId: booking.id,
          amountCents,
          why: booking.userId !== userId ? "user" : "amount",
        });
        return undefined;
      }
      if (holdId !== undefined && booking.holdId === undefined) booking.holdId = holdId;
      if (ENDED_UNPAID.includes(booking.status)) {
        refundAll(booking, "customer_cancelled", "payment after the booking closed");
        return "settle" as const;
      }
      // Paid already (the other of the payment's two events): nothing more.
      if (booking.status !== "AWAITING_PAYMENT") return undefined;
      if (booking.settlements.some((s) => s.key === paidKey(booking))) return undefined;
      booking.settlements.push({
        key: paidKey(booking),
        kind: "slot_check",
        amountCents,
        paidAt: new Date(deps.now()).toISOString(),
      });
      return "check" as const;
    },
    undefined,
    event.id,
  );
  if (next === "settle") await settleBooking(deps, bookingId, event.correlationId);
  if (next === "check") await confirmPaid(deps, bookingId, event.correlationId);
}

/**
 * A paid booking onto its slot (PR #133 review F1, D-171 F2; PR #136 review F1, F9): the slot held
 * again under a new key. Still the booking's: BOOKED and `booking.confirmed` (vendor-service then
 * books the slot). Lost for good (another booking holds or booked it, or the trade is gone): never
 * BOOKED; CANCELLED (`slot_unavailable`), the whole payment back and `booking.cancelled` tells the
 * customer. vendor-service down, or VALIDATION_FAILED (a started slot, or an input it refuses: not a
 * lost slot by itself): left paid-but-unchecked, logged, and the sweep tries again each minute. Once
 * the slot has started, never asked again: cancelled with the whole payment back the same way and
 * ops told (`paid_slot_started`), since a slot that started while the customer paid can no longer be
 * held (vendor-service refuses it). Run after the payment's commit, and by the sweep.
 *
 * vendor-service is asked with no transaction open (D-239), so a slow one holds neither a database
 * connection nor the booking's lock. One booking still gets one slot: the marker saved with the
 * payment is the claim, vendor-service holds the slot in the booking's name however often it is
 * asked (two callers at once, or again after a crash), and the first answer recorded under the lock
 * closes the marker, so the other finds nothing left to do.
 */
export async function confirmPaid(
  deps: Deps,
  bookingId: string,
  correlationId: string,
): Promise<void> {
  const paid = await deps.store.tx(SYSTEM, (tx) => tx.booking(bookingId));
  if (paid === undefined || unchecked(paid) === undefined) return;
  const slot = await checkSlot(deps, paid, correlationId);
  const [settled, status] = await withBooking(deps, bookingId, async (tx, booking) => {
    const owed = await recordSlot(tx, deps, booking, slot, correlationId);
    return [owed, booking.status] as const;
  });
  // Cancelled while vendor-service was asked: its slot was freed before this hold, so once more;
  // and when no answer came, since the hold may have been made (one it has not is no harm).
  const asked = slot.is === "held" || (slot.is === "unknown" && slot.code !== NOT_ASKED);
  if (asked && ENDED_FROM_AWAITING.includes(status)) {
    const slotId = slot.is === "held" ? slot.slotId : paid.slotId;
    await releaseBookingSlot(deps, { ...paid, slotId }, correlationId);
  }
  if (settled) await settleBooking(deps, bookingId, correlationId);
}

/** What vendor-service says of a paid booking's slot; `unknown` is asked again by the sweep. */
type SlotCheck =
  { is: "held"; slotId: string } | { is: "lost" | "started" } | { is: "unknown"; code: string };

const NOT_ASKED = "not_asked";

async function checkSlot(
  deps: Deps,
  booking: BookingRow,
  correlationId: string,
): Promise<SlotCheck> {
  // Ended or moved on: no slot is held for it, and `recordSlot` goes by its state alone.
  if (booking.status !== "AWAITING_PAYMENT") return { is: "unknown", code: NOT_ASKED };
  if (deps.now() >= booking.slotStart.getTime()) return { is: "started" };
  try {
    const { slotId } = await holdSlot(deps, booking, correlationId);
    return { is: "held", slotId };
  } catch (error) {
    const code = remoteCode(error) ?? "unknown";
    return SLOT_LOST.includes(code) ? { is: "lost" } : { is: "unknown", code };
  }
}

/** Records the check's answer under the booking's lock; true when the payment is to be given back. */
async function recordSlot(
  tx: Tx,
  deps: Deps,
  booking: BookingRow,
  slot: SlotCheck,
  correlationId: string,
): Promise<boolean> {
  const log = deps.logger(correlationId);
  const bookingId = booking.id;
  const marker = unchecked(booking);
  if (marker === undefined) return false;
  if (booking.status !== "AWAITING_PAYMENT") {
    // Ended straight from AWAITING_PAYMENT meanwhile: nothing to confirm. Every exit today gave
    // the payment back under the booking's one refund key; one that did not (a later path) still
    // gives it back here, before the marker closes (follow-up N4). The same key, so never twice.
    if (ENDED_FROM_AWAITING.includes(booking.status)) {
      marker.done = true;
      refundAll(booking, "auto_cancelled", "the booking ended before it was confirmed");
      return true;
    }
    // Any other state with its payment unchecked is a defect: the money may rightly be kept
    // (CANCELLED_LATE, NO_SHOW, COMPLETED) or the booking went ahead (BOOKED). Nothing refunded;
    // the marker left open for staff, and ops told (review F2).
    log.error("paid marker open", { code: "paid_marker_open_unexpected", bookingId });
    return false;
  }
  if (slot.is === "unknown") {
    log.warn("slot check pending", { bookingId, code: slot.code });
    unconfirmedAlert(deps, marker, bookingId, correlationId);
    return false;
  }
  marker.done = true;
  if (slot.is !== "held") {
    if (slot.is === "started") {
      log.error("paid booking not confirmed", { code: "paid_slot_started", bookingId });
    }
    const reason = "the time is no longer free";
    refundAll(booking, "auto_cancelled", reason);
    await moveBooking(tx, deps.now, booking, "CANCELLED", "system", "slot_unavailable");
    await cancelled(
      tx,
      deps,
      booking,
      { by: "system", reason, refundCents: booking.totals.totalCents, late: false },
      correlationId,
    );
    return true;
  }
  booking.slotId = slot.slotId;
  await moveBooking(tx, deps.now, booking, "BOOKED", "system");
  await emit(tx, deps.now, orderBookingEvents["booking.confirmed"], {
    data: {
      bookingId: booking.id,
      ref: booking.ref,
      userId: booking.userId,
      vendorId: booking.vendorId,
      slotStart: booking.slotStart.toISOString(),
      slotEnd: booking.slotEnd.toISOString(),
      emergency: booking.emergency,
    },
    actor: { kind: "system" },
    correlationId,
    key: `${booking.id}:confirmed`,
  });
  return false;
}

/** How long a paid booking may wait for its slot check before ops are told at error (N3). */
const UNCONFIRMED_ALERT_MS = 15 * MINUTE;

/**
 * A paid booking still not confirmed onto its slot 15 minutes after payment (follow-up N3): logged
 * at error, `paid_booking_unconfirmed`, ids only, once in each hour from then: on the first check
 * that finds a new hour bucket (whole hours since the 15 minutes), so a missed sweep delays the
 * line, never skips it (review F4). The bucket told is kept on the marker (`alertedHour`, saved with
 * the booking under its lock).
 */
function unconfirmedAlert(
  deps: Deps,
  marker: { paidAt: string; alertedHour?: number | undefined },
  bookingId: string,
  correlationId: string,
): void {
  const since = deps.now() - Date.parse(marker.paidAt) - UNCONFIRMED_ALERT_MS;
  if (!(since >= 0)) return;
  const hour = Math.floor(since / HOUR);
  if (marker.alertedHour !== undefined && hour <= marker.alertedHour) return;
  marker.alertedHour = hour;
  deps.logger(correlationId).error("paid booking unconfirmed", {
    code: "paid_booking_unconfirmed",
    bookingId,
  });
}

/**
 * vendor-service's answers that mean the slot is no longer this booking's to have. VALIDATION_FAILED
 * is not one (PR #136 review F9): it is retried, and a started slot is ended by the clock instead.
 */
const SLOT_LOST = ["SLOT_TAKEN", "NOT_FOUND", "VENDOR_CLOSED"];

const DAY = 24 * 60 * MINUTE;

/**
 * What a cancel does (§12; D-166 items 6, 16, 19): before payment, CANCELLED with nothing to give
 * back. Paid and the pro not started: the vendor's cancel is VENDOR_CANCELLED with everything back;
 * staff's or the system's (a pro no-show, D-166 item 19) everything back, CANCELLED (or
 * VENDOR_CANCELLED once the pro set off: the machine has no CANCELLED from ON_THE_WAY); the
 * customer's free while BOOKED and either 24 hours or more before the slot or the booking was made
 * less than 24 hours before it (same-day, item 16), otherwise late: nothing back
 * (CANCELLED_LATE, item 6). Anything else cannot be cancelled: once the work started (STARTED and
 * on) by nobody, only a dispute (D-185).
 */
function cancelTerms(booking: BookingRow, by: string, now: number, bookedAt: number | undefined) {
  const total = booking.totals.totalCents;
  const back = (to: string) => ({ to, refundCents: total, keptCents: 0, late: false });
  // Paid and not yet confirmed onto its slot (PR #136 review F1): not booked, so free.
  if (unchecked(booking) !== undefined) return back("CANCELLED");
  if (UNPAID.includes(booking.status)) {
    return { to: "CANCELLED", refundCents: 0, keptCents: 0, late: false } as const;
  }
  if (!PAID.includes(booking.status)) return undefined;
  if (by !== "user") return back(booking.status === "BOOKED" ? "CANCELLED" : "VENDOR_CANCELLED");
  const dayBefore = booking.slotStart.getTime() - DAY;
  // Same-day (item 16) counts from when it was booked (paid), not drafted (PR #136 review F8).
  const free =
    booking.status === "BOOKED" &&
    (now <= dayBefore || (bookedAt ?? booking.createdAt.getTime()) > dayBefore);
  if (free) return back("CANCELLED");
  return { to: "CANCELLED_LATE", refundCents: 0, keptCents: total, late: true };
}

/** Whether the customer's cancel of `booking` is late now (§12; D-166 items 6, 16): it keeps the total. */
export function lateTerms(booking: BookingRow, now: number, events: StatusEventRow[]): boolean {
  const bookedAt = events.find((e) => e.to === "BOOKED")?.at.getTime();
  return cancelTerms(booking, "user", now, bookedAt)?.late === true;
}

/**
 * Thrown by a customer's late cancel confirmed in chat (D-166 item 17, D-169 item 8): nothing is
 * cancelled or kept under the key; `cancel` answers the late-cancel page's link instead.
 */
export class LateCancel extends Error {
  constructor(
    readonly booking: BookingRow,
    readonly keptCents: number,
  ) {
    super("a late cancel is made on its page");
    this.name = "LateCancel";
  }
}

/**
 * The wallet's reason for a whole give-back (PR #136 review F17): the pro's side once a cancel ends
 * as VENDOR_CANCELLED; the contract has no no-show reason yet (docs/PENDING.md).
 */
const reasonKind = (by: string, to: string) =>
  to === "VENDOR_CANCELLED"
    ? ("vendor_declined" as const)
    : by === "system"
      ? ("auto_cancelled" as const)
      : ("customer_cancelled" as const);

/**
 * `cancel` for a booking (src/orders.ts `cancel` hands it a booking's id). A preview changes
 * nothing. A cancel that keeps the customer's money (late) is made on the late-cancel PIN page
 * (D-079, D-166 item 17; not built yet), never from the chat: refused here. A confirmed cancel ends
 * the booking under its lock and gives the payment back after commit; `booking.cancelled` frees its
 * slot through vendor-service's consumer, and the slot is also released after commit, best effort
 * (follow-up N1), so a cancel's commit never waits on vendor-service.
 */
export async function cancelBooking(
  deps: Deps,
  input: z.output<(typeof orderBookingMethods)["cancel"]["input"]>,
  correlationId: string,
  k?: Key,
): Promise<{ cancelled: boolean; refundCents: number; keptCents: number }> {
  // A vendor's status event needs its staff and door (0029 `status_events_vendor`), which `cancel`
  // does not carry (PR #136 review F7): a pro cancels through its own path (order-booking B).
  if (input.by === "vendor") throw refuse("INVALID_TRANSITION");
  let ended: BookingRow | undefined;
  const result = await withBooking(
    deps,
    input.refId,
    async (tx, booking) => {
      const events = await tx.statusEvents("booking", booking.id);
      const bookedAt = events.find((e) => e.to === "BOOKED")?.at.getTime();
      const terms = cancelTerms(booking, input.by, deps.now(), bookedAt);
      // Started or ended: no cancel, only a dispute (D-185); the state now tells the caller which.
      if (terms === undefined) return conflict(tx, booking, "booking");
      const shown = { refundCents: terms.refundCents, keptCents: terms.keptCents };
      if (!input.confirm) return { cancelled: false, ...shown };
      // Late: made on the late-cancel page with the PIN (D-079), never here (src/orders.ts `cancel`).
      if (terms.late) throw new LateCancel(booking, terms.keptCents);
      if (terms.refundCents > 0) refundAll(booking, reasonKind(input.by, terms.to), input.reason);
      const marker = unchecked(booking);
      if (marker !== undefined) marker.done = true;
      // The release is after commit (below), never in here (PR #136 review F15).
      await moveBooking(tx, deps.now, booking, terms.to, input.by);
      await cancelled(
        tx,
        deps,
        booking,
        { by: input.by, reason: input.reason, refundCents: terms.refundCents, late: false },
        correlationId,
      );
      ended = booking;
      const out = { cancelled: true, ...shown };
      return k === undefined ? out : recordKey(tx, k, out);
    },
    k,
  );
  if (result.cancelled) await settleBooking(deps, input.refId, correlationId);
  // Also freed here, best effort (follow-up N1): if `booking.cancelled` dead-letters, the slot is
  // still free. A failure is logged; the cancel stands.
  if (ended !== undefined) await releaseBookingSlot(deps, ended, correlationId);
  return result;
}

/**
 * Takes the booking's wallet steps not taken yet (a refund, or a no-show's capture), as `settle` does an
 * order's: after commit, each under its own key; a failure that may pass is left for the sweep
 * (src/retry.ts); a refusal for good is never asked again and staff are told (src/alerts.ts).
 */
export async function settleBooking(
  deps: Deps,
  bookingId: string,
  correlationId: string,
): Promise<void> {
  const booking = await deps.store.tx(SYSTEM, (tx) => tx.booking(bookingId));
  if (booking === undefined) return;
  const log = deps.logger(correlationId);
  const calloutKey = `${booking.id}:capture`;
  // The difference is never charged alone (review L1): the call-out's capture refused for good
  // refuses the difference's too, without asking the wallet.
  let calloutRefused = booking.settlements.some((s) => s.key === calloutKey && s.refused === true);
  for (const step of booking.settlements) {
    if (!untaken(step)) continue;
    if (step.kind !== "refund" && step.kind !== "capture" && step.kind !== "consume") {
      log.error("settlement refused", { bookingId, step: step.kind, code: "not_for_bookings" });
      await holdBack(deps, "booking", bookingId, step.key, correlationId);
      return;
    }
    const call = { correlationId, retry: "same-key-once" as const };
    let refused = false;
    try {
      if (step.kind === "capture" && step.part === "final_extra" && calloutRefused) {
        refused = true;
      } else if (step.kind === "consume") {
        // The final price's links used up (D-169 M2), under `consume:<bookingId>:<revision>`.
        await deps.clients.auth.consumeSecureLinks(
          {
            userId: booking.userId,
            purpose: "final_price",
            refType: "booking",
            refId: booking.id,
            idempotencyKey: step.key,
          },
          call,
        );
      } else if (step.kind === "capture") {
        // A link payment's hold may not be reported yet (`hold.created`): the sweep takes it later.
        // The difference only ever from its own hold (review L3).
        const holdId = step.part === "final_extra" ? step.holdId : (step.holdId ?? booking.holdId);
        if (holdId === undefined) {
          log.info("capture waits for its hold", { bookingId });
          await holdBack(deps, "booking", bookingId, step.key, correlationId);
          return;
        }
        const charge = () =>
          deps.clients.wallet.capture(
            { holdId, splits: step.splits, idempotencyKey: step.key },
            call,
          );
        // A refusal is believed only when it is given twice (D-239): the other caller (the sweep, or
        // what someone does on the booking) may have taken this charge a moment ago, and the wallet
        // then says CONFLICT once and, asked again under the same key, answers with that charge.
        await charge().catch((error: unknown) => {
          if (refusedForGood(error) === undefined) throw error;
          return charge();
        });
      } else {
        await deps.clients.wallet.refund(
          {
            refType: "booking",
            refId: booking.id,
            amountCents: step.amountCents,
            reasonKind: step.reasonKind,
            reason: step.reason,
            idempotencyKey: step.key,
          },
          call,
        );
      }
    } catch (error) {
      const code = refusedForGood(error);
      if (code === undefined) {
        log.warn("settlement pending", { bookingId, step: step.kind });
        await holdBack(deps, "booking", bookingId, step.key, correlationId);
        return;
      }
      log.error("settlement refused", { bookingId, step: step.kind, code });
      // A booking's charge refused (a lapsed card, CONFLICT; D-174 item 8): never COMPLETED.
      if (step.kind === "capture") {
        log.error("booking capture refused", { code: "booking_capture_refused", bookingId });
      }
      refused = true;
    }
    if (refused && step.key === calloutKey) calloutRefused = true;
    await withSteps(deps, "booking", booking.id, (steps) => {
      const mine = steps.find((s) => s.key === step.key);
      // Taken meanwhile by the other caller under the same key (review M1b): its success stands.
      return mine !== undefined && answered(mine, refused, deps.now());
    });
  }
  await completeIfCharged(deps, bookingId, correlationId);
}

/**
 * DONE → COMPLETED once every capture of the booking is taken (none refused) and `booking.completed`
 * tells the customer (D-166: done follows approval and the charge). A capture refused for good
 * leaves it DONE for staff (D-174 item 8).
 */
export async function completeIfCharged(deps: Deps, bookingId: string, correlationId: string) {
  const charged = (b: BookingRow) => {
    const captures = b.settlements.filter((s) => s.kind === "capture");
    return (
      b.status === "DONE" &&
      captures.length > 0 &&
      captures.every((s) => s.done === true && s.refused !== true)
    );
  };
  const now = await deps.store.tx(SYSTEM, (tx) => tx.booking(bookingId));
  if (now === undefined || !charged(now)) return;
  await withBooking(deps, bookingId, async (tx, b) => {
    if (!charged(b)) return;
    await moveBooking(tx, deps.now, b, "COMPLETED", "system");
    await emit(tx, deps.now, orderBookingEvents["booking.completed"], {
      data: { bookingId: b.id, ref: b.ref },
      actor: { kind: "system" },
      correlationId,
      key: `${b.id}:completed`,
    });
  });
}

const HOUR = 60 * MINUTE;
/** The wallet's 5-day rule (D-152 amendment): a slot ending later than this after the link is charged at once. */
const CHARGE_AT_ONCE_MS = 5 * DAY;

/**
 * D-165's hold deadline for a booking (D-173): one paid by an authorisation (its slot ends within
 * 5 days of its link, the wallet's rule; measured from AWAITING_PAYMENT, which follows the link, so
 * no authorisation is missed) is ended 6 days after BOOKED if the pro has not started: CANCELLED
 * (VENDOR_CANCELLED once the pro set off), everything back, and `booking.cancelled` (which tells
 * the customer and frees the slot at vendor-service).
 * Started and still not charged: ops are told once an hour (BookingWorkflow's capture is
 * order-booking C). True when the deadline has passed.
 */
export async function bookingDeadline(
  deps: Deps,
  booking: BookingRow,
  correlationId: string,
): Promise<boolean> {
  if (UNPAID.includes(booking.status) || closedBooking(booking)) return false;
  const now = deps.now();
  if (now < booking.createdAt.getTime() + HOLD_CANCEL_AFTER_MS) return false;
  const events = await deps.store.tx(SYSTEM, (tx) => tx.statusEvents("booking", booking.id));
  const deadline = holdDeadlineOf(booking, events);
  if (deadline === undefined || now < deadline) return false;
  const log = deps.logger(correlationId);
  // Started and not yet charged (order-booking C): every wait ends here at the latest (D-166 item
  // 21): the approved call-out alone, the booking done, staff alerted.
  if (UNCHARGED.includes(booking.status)) {
    const ended = await withBooking(deps, booking.id, async (tx, locked) => {
      if (!UNCHARGED.includes(locked.status)) return false;
      await endCalloutOnly(tx, deps, locked, "hold_deadline", correlationId);
      return true;
    });
    if (ended) await settleBooking(deps, booking.id, correlationId);
    return true;
  }
  if (!PAID.includes(booking.status)) {
    if ((now - deadline) % HOUR < MINUTE) {
      log.error("hold deadline", { code: "hold_deadline_not_cancellable", bookingId: booking.id });
    }
    return true;
  }
  try {
    const ended = await withBooking(deps, booking.id, async (tx, locked) => {
      if (!PAID.includes(locked.status)) return undefined;
      const reason = "the booking could not go ahead in time";
      refundAll(locked, "auto_cancelled", reason);
      const to = locked.status === "BOOKED" ? "CANCELLED" : "VENDOR_CANCELLED";
      await moveBooking(tx, deps.now, locked, to, "system", "hold_deadline");
      await cancelled(
        tx,
        deps,
        locked,
        { by: "system", reason, refundCents: locked.totals.totalCents, late: false },
        correlationId,
      );
      return locked;
    });
    if (ended !== undefined) {
      log.error("hold deadline", { code: "hold_deadline_cancelled", bookingId: booking.id });
      await settleBooking(deps, booking.id, correlationId);
      // After commit, best effort, as a cancel's (follow-up N1).
      await releaseBookingSlot(deps, ended, correlationId);
    }
  } catch {
    log.error("hold deadline", { code: "hold_deadline_failed", bookingId: booking.id });
  }
  return true;
}

/** Started, and nothing charged yet: the final price's states (order-booking C). */
const UNCHARGED = ["STARTED", "FINAL_QUOTE_PENDING", "FINAL_APPROVED"];

/**
 * D-165's hold deadline of a booking paid by an authorisation (D-173 item 6): 6 days after BOOKED,
 * for a slot ending within 5 days of its link (measured from AWAITING_PAYMENT). Undefined for a
 * booking charged at once (the wallet's 5-day rule), which holds no authorisation.
 */
export function holdDeadlineOf(booking: BookingRow, events: StatusEventRow[]): number | undefined {
  const linkAt = events.find((e) => e.to === "AWAITING_PAYMENT")?.at ?? booking.createdAt;
  if (booking.slotEnd.getTime() > linkAt.getTime() + CHARGE_AT_ONCE_MS) return undefined;
  const bookedAt = events.find((e) => e.to === "BOOKED")?.at ?? booking.createdAt;
  return bookedAt.getTime() + HOLD_CANCEL_AFTER_MS;
}

/** A booking the machine can no longer move (src/machine.ts). */
export const closedBooking = (booking: BookingRow): boolean =>
  (MACHINES.booking[booking.status] ?? []).length === 0;
