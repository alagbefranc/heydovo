import { orderBookingEvents } from "@heydovo/contracts";
import type { BookingDraft, orderBookingMethods } from "@heydovo/contracts";
import type { z } from "zod";

import { claimKey, emit, keyed, recordKey, SYSTEM } from "./deps";
import type { Deps } from "./deps";
import { linkKey, underLease } from "./lease";
import { uuidv7 } from "./lib/ids";
import { move } from "./machine";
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
import type { BookingRow, Tx } from "./store";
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
  actorKind: "user" | "system",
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
      await deps.clients.vendors
        .holdSlot(
          {
            vendorId: booking.vendorId,
            startsAt: booking.slotStart.toISOString(),
            endsAt: booking.slotEnd.toISOString(),
            bookingId: booking.id,
            idempotencyKey: `${booking.id}:slot`,
          },
          { correlationId, retry: "same-key-once" },
        )
        .catch(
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
                await moveBooking(tx, deps.now, locked, "EXPIRED", "system", "link_expired");
              }
            }),
        );
        return withBooking(
          deps,
          booking.id,
          async (tx, locked) => {
            check(locked);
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
 * Paid (the link's `payment.succeeded`, or its `hold.created`): BOOKED and `booking.confirmed`,
 * which tells the customer. The slot is not booked at vendor-service: no consumer there yet, so its
 * hold lapses after 30 minutes (docs/PENDING.md, a contract change for the owner). Money that does
 * not match (another user, another amount) or arrives for a booking no longer awaiting it is logged
 * as an error for ops; its automatic return is not built (docs/PENDING.md).
 */
export async function bookingPaid(
  deps: Deps,
  bookingId: string,
  userId: string,
  amountCents: number,
  holdId: string | undefined,
  event: { id: string; correlationId: string },
): Promise<void> {
  await withBooking(
    deps,
    bookingId,
    async (tx, booking) => {
      const unmatched = (why: string) => {
        deps.logger(event.correlationId).error("unmatched payment", {
          bookingId: booking.id,
          amountCents,
          why,
        });
      };
      const plan = booking.paymentPlan;
      if (booking.userId !== userId || amountCents !== plan.linkCents + plan.walletCents) {
        unmatched(booking.userId !== userId ? "user" : "amount");
        return;
      }
      if (holdId !== undefined && booking.holdId === undefined) booking.holdId = holdId;
      if (booking.status !== "AWAITING_PAYMENT") {
        if (booking.status !== "BOOKED") unmatched("status");
        return;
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
    },
    undefined,
    event.id,
  );
}
