import type { BookingDraft, orderBookingMethods } from "@heydovo/contracts";
import type { z } from "zod";

import { claimKey, keyed, recordKey } from "./deps";
import type { Deps } from "./deps";
import { uuidv7 } from "./lib/ids";
import { move } from "./machine";
import { priceOrder } from "./money";
import { mapRemote, planFor, userActor } from "./orders";
import { refuse } from "./refuse";
import type { BookingRow, Tx } from "./store";
import { bookingSummaryHash } from "./summary";

/**
 * Trades bookings (D-138 item 2; docs/ALGORITHMS.md §3–5). `createBookingDraft` prices the
 * call-out fee (the emergency one for an emergency, when the trade set one) with the tax rates of
 * the customer's address, plus the service fee (§3: no delivery fee for trades), and shows the
 * summary. The service, its fee and whether its trade is approved come from catalogue-quotes'
 * `getService`; the trade from vendor-service (approved, a service vendor); the slot must be one of
 * the trade's free slots (`getAvailability`); it is held at confirmation (`holdSlot`, not built).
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
    const paymentPlan = await planFor(deps, input.userId, totals.totalCents, correlationId);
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
