import { orderBookingEvents } from "@heydovo/contracts";
import type { BookingDraft, orderBookingMethods, RefundReasonKind } from "@heydovo/contracts";
import type { z } from "zod";

import { HOLD_CANCEL_AFTER_MS } from "./deadline";
import { claimKey, emit, keyed, recordKey, remoteCode, SYSTEM } from "./deps";
import type { Deps, Key } from "./deps";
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
import { refusedForGood } from "./settle";
import type { BookingRow, StatusEventRow, Tx } from "./store";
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
  actorKind: StatusEventRow["actorKind"],
  reason?: string,
): Promise<void> {
  const from = booking.status;
  booking.status = move("booking", from, to);
  booking.updatedAt = new Date(now());
  await tx.addStatusEvent({
    refType: "booking",
    refId: booking.id,
    from,
    to,
    actorKind,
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
          () =>
            withBooking(deps, booking.id, async (tx, locked) => {
              // Only the summary whose link it was, if nothing moved it meanwhile.
              if (locked.status === "SUMMARY_SHOWN" && locked.summaryHash === booking.summaryHash) {
                locked.slotId = held.slotId;
                await releaseBookingSlot(deps, locked, correlationId);
                await moveBooking(tx, deps.now, locked, "EXPIRED", "system", "link_expired");
              }
            }),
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
 * Frees the booking's slot at vendor-service (PR #133 review F8, D-173), naming the booking, so a
 * slot since held or booked by another booking is never freed (vendor-service answers NOT_FOUND,
 * benign here). Called only under the booking's lock, in the transaction that ends the booking, so
 * it never races the booking's own confirm. Any other failure is thrown: the transaction is undone
 * and the sweep or the caller tries again.
 */
export async function releaseBookingSlot(
  deps: Deps,
  booking: BookingRow,
  correlationId: string,
): Promise<void> {
  if (booking.slotId === undefined) return;
  await deps.clients.vendors
    .releaseSlot(
      { slotId: booking.slotId, bookingId: booking.id, idempotencyKey: `${booking.id}:release` },
      { correlationId, retry: "same-key-once" },
    )
    .catch((error: unknown) => {
      if (remoteCode(error) !== "NOT_FOUND") throw error;
    });
}

/** Before payment: ended with nothing to give back. */
const UNPAID = ["DRAFT", "SUMMARY_SHOWN", "AWAITING_PAYMENT"];
/** Ended before it was ever paid (a cancel before payment is CANCELLED with no refund). */
const ENDED_UNPAID = ["EXPIRED", "FAILED", "CANCELLED"];
/** Paid, and the pro not started: the states a cancel ends with money back or kept (§12). */
const PAID = ["BOOKED", "ON_THE_WAY"];

/**
 * The booking's whole payment back (link only: its total). One key per booking: it is paid once
 * (the wallet takes one payment per part), so whichever path gives it back first is the only one
 * (a cancel, the slot lost, the hold deadline, money after it ended), and the wallet refunds a
 * charge or voids an authorisation alike (`refund`, D-152).
 */
function refundAll(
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
async function cancelled(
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
) {
  await emit(tx, deps.now, orderBookingEvents["booking.cancelled"], {
    data: { bookingId: booking.id, ref: booking.ref, ...data },
    actor: { kind: data.by === "user" ? "user" : "system" },
    correlationId,
    key: `${booking.id}:cancelled`,
  });
}

/**
 * Paid (the link's `payment.succeeded`, or its `hold.created`). While the booking awaits it, the
 * slot is checked again first, synchronously, by holding it under a new key (PR #133 review F1,
 * D-171 F2): still the booking's, BOOKED and `booking.confirmed` (vendor-service then books the
 * slot); lost (another booking holds or booked it, it has started, or the trade is gone), never
 * BOOKED: CANCELLED, the whole payment back and `booking.cancelled` tells the customer; vendor-
 * service down, thrown, so the event is retried. Money for a booking that ended before it was paid
 * (expired, failed, cancelled) is given back (design doc A). Money that does not match (another
 * user, another amount) is logged as an error for ops, never refunded from here.
 */
export async function bookingPaid(
  deps: Deps,
  bookingId: string,
  userId: string,
  amountCents: number,
  holdId: string | undefined,
  event: { id: string; correlationId: string },
): Promise<void> {
  const settled = await withBooking(
    deps,
    bookingId,
    async (tx, booking) => {
      const plan = booking.paymentPlan;
      if (booking.userId !== userId || amountCents !== plan.linkCents + plan.walletCents) {
        deps.logger(event.correlationId).error("unmatched payment", {
          bookingId: booking.id,
          amountCents,
          why: booking.userId !== userId ? "user" : "amount",
        });
        return false;
      }
      if (holdId !== undefined && booking.holdId === undefined) booking.holdId = holdId;
      if (ENDED_UNPAID.includes(booking.status)) {
        refundAll(booking, "customer_cancelled", "payment after the booking closed");
        return true;
      }
      // Paid already (the other of the payment's two events): nothing more.
      if (booking.status !== "AWAITING_PAYMENT") return false;
      const lost = await holdSlot(deps, booking, event.correlationId).then(
        (held) => {
          booking.slotId = held.slotId;
          return false;
        },
        (error: unknown) => {
          const code = remoteCode(error);
          if (code !== undefined && SLOT_LOST.includes(code)) return true;
          throw error;
        },
      );
      if (lost) {
        const reason = "the time is no longer free";
        refundAll(booking, "auto_cancelled", reason);
        await moveBooking(tx, deps.now, booking, "CANCELLED", "system", "slot_unavailable");
        await cancelled(
          tx,
          deps,
          booking,
          { by: "system", reason, refundCents: booking.totals.totalCents, late: false },
          event.correlationId,
        );
        return true;
      }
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
        correlationId: event.correlationId,
        key: `${booking.id}:confirmed`,
      });
      return false;
    },
    undefined,
    event.id,
  );
  if (settled) await settleBooking(deps, bookingId, event.correlationId);
}

/** vendor-service's answers that mean the slot is no longer this booking's to have. */
const SLOT_LOST = ["SLOT_TAKEN", "VALIDATION_FAILED", "NOT_FOUND", "VENDOR_CLOSED"];

const DAY = 24 * 60 * MINUTE;

/**
 * What a cancel does (§12; D-166 items 6, 16, 19): before payment, CANCELLED with nothing to give
 * back. Paid and the pro not started: the vendor's cancel is VENDOR_CANCELLED with everything back;
 * staff's or the system's (a pro no-show, D-166 item 19) everything back, CANCELLED (or
 * VENDOR_CANCELLED once the pro set off: the machine has no CANCELLED from ON_THE_WAY); the
 * customer's free while BOOKED and either 24 hours or more before the slot or the booking was made
 * less than 24 hours before it (same-day, item 16), otherwise late: nothing back
 * (CANCELLED_LATE, item 6). Anything else cannot be cancelled here.
 */
function cancelTerms(booking: BookingRow, by: string, now: number) {
  if (UNPAID.includes(booking.status)) {
    return { to: "CANCELLED", refundCents: 0, keptCents: 0, late: false } as const;
  }
  if (!PAID.includes(booking.status)) return undefined;
  const total = booking.totals.totalCents;
  const back = (to: string) => ({ to, refundCents: total, keptCents: 0, late: false });
  if (by === "vendor") return back("VENDOR_CANCELLED");
  if (by !== "user") return back(booking.status === "BOOKED" ? "CANCELLED" : "VENDOR_CANCELLED");
  const dayBefore = booking.slotStart.getTime() - DAY;
  const free =
    booking.status === "BOOKED" && (now <= dayBefore || booking.createdAt.getTime() > dayBefore);
  if (free) return back("CANCELLED");
  return { to: "CANCELLED_LATE", refundCents: 0, keptCents: total, late: true };
}

const REASON_KIND = {
  user: "customer_cancelled",
  vendor: "vendor_declined",
  staff: "customer_cancelled",
  system: "auto_cancelled",
} as const;

/**
 * `cancel` for a booking (src/orders.ts `cancel` hands it a booking's id). A preview changes
 * nothing. A cancel that keeps the customer's money (late) is made on the late-cancel PIN page
 * (D-079, D-166 item 17; not built yet), never from the chat: refused here. A confirmed cancel ends
 * the booking under its lock, frees its slot (F8) and gives the payment back after commit.
 */
export async function cancelBooking(
  deps: Deps,
  input: z.output<(typeof orderBookingMethods)["cancel"]["input"]>,
  correlationId: string,
  k?: Key,
): Promise<{ cancelled: boolean; refundCents: number; keptCents: number }> {
  const result = await withBooking(
    deps,
    input.refId,
    async (tx, booking) => {
      const terms = cancelTerms(booking, input.by, deps.now());
      if (terms === undefined) throw refuse("INVALID_TRANSITION");
      const shown = { refundCents: terms.refundCents, keptCents: terms.keptCents };
      if (!input.confirm) return { cancelled: false, ...shown };
      if (terms.late) throw refuse("INVALID_TRANSITION");
      if (terms.refundCents > 0) refundAll(booking, REASON_KIND[input.by], input.reason);
      await releaseBookingSlot(deps, booking, correlationId);
      await moveBooking(tx, deps.now, booking, terms.to, input.by);
      await cancelled(
        tx,
        deps,
        booking,
        { by: input.by, reason: input.reason, refundCents: terms.refundCents, late: false },
        correlationId,
      );
      const out = { cancelled: true, ...shown };
      return k === undefined ? out : recordKey(tx, k, out);
    },
    k,
  );
  if (result.cancelled) await settleBooking(deps, input.refId, correlationId);
  return result;
}

/**
 * Takes the booking's wallet steps not taken yet (a refund only, for now), as `settle` does an
 * order's: after commit, each under its own key; a failure that may pass is left for the sweep; a
 * refusal for good is marked done and `refused` and ops are told.
 */
export async function settleBooking(
  deps: Deps,
  bookingId: string,
  correlationId: string,
): Promise<void> {
  const booking = await deps.store.tx(SYSTEM, (tx) => tx.booking(bookingId));
  if (booking === undefined) return;
  const log = deps.logger(correlationId);
  for (const step of booking.settlements) {
    if (step.done === true) continue;
    if (step.kind !== "refund") {
      log.error("settlement refused", { bookingId, step: step.kind, code: "not_for_bookings" });
      return;
    }
    let refused = false;
    try {
      await deps.clients.wallet.refund(
        {
          refType: "booking",
          refId: booking.id,
          amountCents: step.amountCents,
          reasonKind: step.reasonKind,
          reason: step.reason,
          idempotencyKey: step.key,
        },
        { correlationId, retry: "same-key-once" },
      );
    } catch (error) {
      const code = refusedForGood(error);
      if (code === undefined) {
        log.warn("settlement pending", { bookingId, step: step.kind });
        return;
      }
      log.error("settlement refused", { bookingId, step: step.kind, code });
      refused = true;
    }
    await withBooking(deps, booking.id, (_tx, fresh) => {
      const mine = fresh.settlements.find((s) => s.key === step.key);
      if (mine === undefined) return;
      mine.done = true;
      if (refused) mine.refused = true;
    });
  }
}

const HOUR = 60 * MINUTE;
/** The wallet's 5-day rule (D-152 amendment): a slot ending later than this after the link is charged at once. */
const CHARGE_AT_ONCE_MS = 5 * DAY;

/**
 * D-165's hold deadline for a booking (D-173): one paid by an authorisation (its slot ends within
 * 5 days of its link, the wallet's rule; measured from AWAITING_PAYMENT, which follows the link, so
 * no authorisation is missed) is ended 6 days after BOOKED if the pro has not started: CANCELLED
 * (VENDOR_CANCELLED once the pro set off), everything back, the slot freed and the customer told.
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
  const linkAt = events.find((e) => e.to === "AWAITING_PAYMENT")?.at ?? booking.createdAt;
  if (booking.slotEnd.getTime() > linkAt.getTime() + CHARGE_AT_ONCE_MS) return false;
  const bookedAt = events.find((e) => e.to === "BOOKED")?.at ?? booking.createdAt;
  const deadline = bookedAt.getTime() + HOLD_CANCEL_AFTER_MS;
  if (now < deadline) return false;
  const log = deps.logger(correlationId);
  if (!PAID.includes(booking.status)) {
    if ((now - deadline) % HOUR < MINUTE) {
      log.error("hold deadline", { code: "hold_deadline_not_cancellable", bookingId: booking.id });
    }
    return true;
  }
  try {
    const ended = await withBooking(deps, booking.id, async (tx, locked) => {
      if (!PAID.includes(locked.status)) return false;
      const reason = "the booking could not go ahead in time";
      refundAll(locked, "auto_cancelled", reason);
      await releaseBookingSlot(deps, locked, correlationId);
      const to = locked.status === "BOOKED" ? "CANCELLED" : "VENDOR_CANCELLED";
      await moveBooking(tx, deps.now, locked, to, "system", "hold_deadline");
      await cancelled(
        tx,
        deps,
        locked,
        { by: "system", reason, refundCents: locked.totals.totalCents, late: false },
        correlationId,
      );
      return true;
    });
    if (ended) {
      log.error("hold deadline", { code: "hold_deadline_cancelled", bookingId: booking.id });
      await settleBooking(deps, booking.id, correlationId);
    }
  } catch {
    log.error("hold deadline", { code: "hold_deadline_failed", bookingId: booking.id });
  }
  return true;
}

/** A booking the machine can no longer move (src/machine.ts). */
export const closedBooking = (booking: BookingRow): boolean =>
  (MACHINES.booking[booking.status] ?? []).length === 0;
