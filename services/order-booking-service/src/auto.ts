import type { VendorActor } from "@heydovo/contracts";
import type { z } from "zod";

import { SYSTEM } from "./deps";
import type { Deps } from "./deps";
import { proStep, SET_OFF_WINDOW_MS } from "./pro";
import type { BookingRow, OrderRow } from "./store";
import { accept, markReady } from "./vendor";

/**
 * Staging's sample shops (D-141): the listed vendors accept a paid order at once and mark it ready
 * a little later, so the owner sees the whole flow (accepted, ready, the test courier, delivered)
 * without a shop on the other end. Only after CONFIRMED, so the customer's YES and the PIN or the
 * payment came first (rule 8); through the same `accept` and `markReady` a vendor's tap takes, with
 * their events, under one key each (rule 9). Run by the minute's sweep, so "at once" is within a
 * minute. Never in production (src/config.ts refuses the variable there; anywhere but staging it
 * is ignored, src/index.ts).
 */
export const AUTO_READY_AFTER_MS = 2 * 60_000;
/** The made-up staff id the sample shops act as; it names no person. */
export const AUTO_STAFF_ID = "00000000-0000-7000-8000-00000000a7a7";

/**
 * Staging's seed plumber (D-166 item 10, D-179), on the same list: a paid booking is set off 5
 * minutes after BOOKED (and no earlier than `SET_OFF_WINDOW_MS`, 2 hours, before the slot, as any
 * pro), with an ETA 5 minutes on, and started at that ETA, through the same
 * `updateBookingStatus` a pro's tap takes, under one key each. 5 minutes, not the shops' 2, so the
 * owner can still try the free cancel while BOOKED and see the late one while on the way. Never a
 * no-show or a cancel (nothing that moves money); the final price is order-booking C's.
 */
export const AUTO_SET_OFF_AFTER_MS = 5 * 60_000;
export const AUTO_START_AFTER_MS = 5 * 60_000;

/** The auto-accept list in force: staging only. */
export function autoAcceptVendors(config: {
  ENVIRONMENT: string;
  AUTO_ACCEPT_VENDOR_IDS?: readonly string[] | undefined;
}): readonly string[] | undefined {
  return config.ENVIRONMENT === "staging" ? config.AUTO_ACCEPT_VENDOR_IDS : undefined;
}

export async function autoBookingStep(
  deps: Deps,
  booking: BookingRow,
  correlationId: string,
): Promise<void> {
  if (!deps.bookingsLifecycle || deps.autoAcceptVendorIds?.includes(booking.vendorId) !== true) {
    return;
  }
  const wait = { BOOKED: AUTO_SET_OFF_AFTER_MS, ON_THE_WAY: AUTO_START_AFTER_MS }[booking.status];
  if (wait === undefined || deps.now() < booking.updatedAt.getTime() + wait) return;
  // Never sets off before a pro may (PR #148 review M1): it waits quietly, not refused each minute.
  if (deps.now() < booking.slotStart.getTime() - SET_OFF_WINDOW_MS) return;
  // Started only after the plumber's own set-off, never one a person made (as the shops' ready).
  if (booking.status === "ON_THE_WAY") {
    const events = await deps.store.tx(SYSTEM, (tx) => tx.statusEvents("booking", booking.id));
    if (events.at(-1)?.staffId !== AUTO_STAFF_ID) return;
  }
  const vendor = await deps.clients.vendors.getVendor(
    { vendorId: booking.vendorId },
    { correlationId },
  );
  if (vendor.status !== "approved") return;
  const status = booking.status === "BOOKED" ? "ON_THE_WAY" : "STARTED";
  await proStep(
    deps,
    {
      ref: booking.ref,
      status,
      actor: {
        kind: "vendor",
        id: AUTO_STAFF_ID,
        vendorId: booking.vendorId,
        role: "owner",
        locationIds: [],
        vendorStatus: vendor.status,
        via: "portal",
      },
      idempotencyKey: `${booking.id}:auto-${status}`,
    },
    correlationId,
    status === "ON_THE_WAY" ? new Date(deps.now() + AUTO_START_AFTER_MS) : undefined,
  );
}

export async function autoStep(deps: Deps, order: OrderRow, correlationId: string): Promise<void> {
  if (deps.autoAcceptVendorIds?.includes(order.vendorId) !== true) return;
  const due =
    order.status === "CONFIRMED" ||
    (order.status === "PREPARING" && deps.now() >= order.updatedAt.getTime() + AUTO_READY_AFTER_MS);
  if (!due) return;
  // Ready only after the sample shop's own accept, never one a person made (D-141: accept, then ready).
  if (order.status === "PREPARING") {
    const events = await deps.store.tx(SYSTEM, (tx) => tx.statusEvents("order", order.id));
    if (events.at(-1)?.staffId !== AUTO_STAFF_ID) return;
  }
  // The vendor's status from vendor-service, as for a person's tap (D-040).
  const vendor = await deps.clients.vendors.getVendor(
    { vendorId: order.vendorId },
    { correlationId },
  );
  if (vendor.status !== "approved") return;
  const actor: z.output<typeof VendorActor> = {
    kind: "vendor",
    id: AUTO_STAFF_ID,
    vendorId: order.vendorId,
    role: "owner",
    locationIds: [order.locationId],
    vendorStatus: vendor.status,
    via: "portal",
  };
  if (order.status === "CONFIRMED") {
    await accept(
      deps,
      { ref: order.ref, actor, idempotencyKey: `${order.id}:auto-accept` },
      correlationId,
    );
  } else {
    await markReady(
      deps,
      { ref: order.ref, actor, idempotencyKey: `${order.id}:auto-ready` },
      correlationId,
    );
  }
}
