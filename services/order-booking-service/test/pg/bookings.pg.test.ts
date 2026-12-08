import { userServiceEvents } from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import { postgresStore, urlConnect, withActor } from "../../src/db";
import { uuidv7 } from "../../src/lib/ids";
import type { BookingRow } from "../../src/store";
import { must } from "../helpers";
import { pgSetup, URL } from "./real";

/**
 * Trades bookings in the real store (D-138 item 2): BOOKING_INSERT_SQL puts every field in its
 * column; BOOKING_SAVE_SQL keeps what a booking's life changes (the slot held, the wallet steps,
 * the erasure date and the erased snapshot, D-173); and a customer whose booking still holds its
 * snapshot is not answered erased yet.
 */
const pg = describe.skipIf(URL === undefined);

const booking = (userId = uuidv7()): BookingRow => {
  const now = new Date("2026-12-04T12:00:00.000Z");
  return {
    id: uuidv7(),
    ref: `B${String(Math.floor(Math.random() * 1e6)).padStart(6, "0")}`,
    userId,
    vendorId: uuidv7(),
    vendorName: "Fix-It",
    serviceId: uuidv7(),
    serviceName: "Leak repair",
    slotStart: new Date("2026-12-06T15:00:00.000Z"),
    slotEnd: new Date("2026-12-06T17:00:00.000Z"),
    emergency: true,
    addressId: uuidv7(),
    address: {
      line1: "1 King St W",
      city: "Toronto",
      province: "ON",
      postalCode: "M5H 1A1",
      country: "CA",
    },
    notes: "Under the sink",
    photoKeys: ["inbound/m1/0"],
    settlements: [],
    status: "SUMMARY_SHOWN",
    calloutFeeCents: 14_900,
    totals: {
      itemsSubtotalCents: 14_900,
      itemsTaxCents: 1_937,
      feesTaxCents: 33,
      taxCents: 1_970,
      deliveryFeeCents: 0,
      serviceFeeCents: 250,
      totalCents: 17_120,
    },
    commissionBps: 750,
    province: "ON",
    summaryHash: "d".repeat(64),
    summaryShownAt: new Date(now.getTime() + 1),
    paymentPlan: { walletCents: 0, linkCents: 17_120 },
    idempotencyKey: `bk-${uuidv7()}`,
    correlationId: uuidv7(),
    createdAt: now,
    updatedAt: new Date(now.getTime() + 2),
  };
};

const read = (id: string) =>
  withActor(urlConnect(must(URL)), { kind: "system" }, async (db) =>
    must(
      (
        await db.query(
          `select id, ref, user_id, vendor_id, vendor_name, service_id, service_name, quote_id,
           slot_start, slot_end, emergency, address_id, address, notes, photo_keys, status,
           callout_fee_cents, items_tax_cents, fees_tax_cents, tax_cents, service_fee_cents,
           total_cents, commission_bps, province, summary_hash, summary_shown_at, payment_plan,
           idempotency_key, correlation_id, created_at, updated_at
           from orders.bookings where id = $1`,
          [id],
        )
      ).rows[0] as Record<string, unknown>,
    ),
  );

pg("trades bookings in the store (real database, svc_orders_app)", () => {
  it("stores a booking as its customer, every field in its column", async () => {
    const b = booking();
    const s = postgresStore(urlConnect(must(URL)));
    expect(
      await s.tx({ kind: "user", userId: b.userId }, (tx) => tx.insertBooking(b), "write"),
    ).toBe(true);
    expect(await read(b.id)).toEqual({
      id: b.id,
      ref: b.ref,
      user_id: b.userId,
      vendor_id: b.vendorId,
      vendor_name: "Fix-It",
      service_id: b.serviceId,
      service_name: "Leak repair",
      quote_id: null,
      slot_start: b.slotStart,
      slot_end: b.slotEnd,
      emergency: true,
      address_id: b.addressId,
      address: b.address,
      notes: "Under the sink",
      photo_keys: ["inbound/m1/0"],
      status: "SUMMARY_SHOWN",
      callout_fee_cents: 14_900,
      items_tax_cents: 1_937,
      fees_tax_cents: 33,
      tax_cents: 1_970,
      service_fee_cents: 250,
      total_cents: 17_120,
      commission_bps: 750,
      province: "ON",
      summary_hash: b.summaryHash,
      summary_shown_at: b.summaryShownAt,
      payment_plan: b.paymentPlan,
      idempotency_key: b.idempotencyKey,
      correlation_id: b.correlationId,
      created_at: b.createdAt,
      updated_at: b.updatedAt,
    });
  });

  it("saves the slot held, the wallet steps, the erasure date and the erased snapshot", async () => {
    const b = booking();
    const s = postgresStore(urlConnect(must(URL)));
    await s.tx({ kind: "user", userId: b.userId }, (tx) => tx.insertBooking(b), "write");
    const eraseAfter = new Date("2027-04-01T00:00:00.000Z");
    const steps = [
      {
        key: `${b.id}:refund`,
        kind: "refund" as const,
        amountCents: 17_120,
        reasonKind: "auto_cancelled" as const,
        reason: "the time is no longer free",
      },
    ];
    await s.tx(
      { kind: "system" },
      async (tx) => {
        const locked = must(await tx.booking(b.id, true));
        locked.status = "CANCELLED";
        locked.slotId = uuidv7();
        locked.settlements = steps;
        locked.eraseAfter = eraseAfter;
        await tx.saveBooking(locked);
      },
      "write",
    );
    const saved = must(await s.tx({ kind: "system" }, (tx) => tx.booking(b.id)));
    expect(saved).toMatchObject({ status: "CANCELLED", settlements: steps, eraseAfter });
    expect(saved.slotId).toBeDefined();
    // A refund not taken keeps a closed booking on the sweep's list.
    const open = await s.tx({ kind: "system" }, (tx) => tx.openBookings(100_000, undefined));
    expect(open.map((o) => o.id)).toContain(b.id);
    const due = await s.tx({ kind: "system" }, (tx) => tx.bookingsToErase(eraseAfter, 100_000));
    expect(due.map((o) => o.id)).toContain(b.id);
    await s.tx(
      { kind: "system" },
      async (tx) => {
        const locked = must(await tx.booking(b.id, true));
        locked.address = undefined;
        locked.notes = undefined;
        locked.photoKeys = [];
        locked.settlements = steps.map((x) => ({ ...x, done: true }));
        await tx.saveBooking(locked);
      },
      "write",
    );
    expect(await read(b.id)).toMatchObject({ address: null, notes: null, photo_keys: [] });
    const after = await s.tx({ kind: "system" }, (tx) => tx.bookingsToErase(eraseAfter, 100_000));
    expect(after.map((o) => o.id)).not.toContain(b.id);
    const closed = await s.tx({ kind: "system" }, (tx) => tx.openBookings(100_000, undefined));
    expect(closed.map((o) => o.id)).not.toContain(b.id);
  });

  it("a customer's booking gets its erasure date; no answer while its snapshot is kept", async () => {
    const t = pgSetup();
    const b = booking();
    await t.store.tx({ kind: "user", userId: b.userId }, (tx) => tx.insertBooking(b), "write");
    await t.deliver(userServiceEvents["user.closed"], {
      userId: b.userId,
      mode: "delete",
      closedAt: new Date(t.now()).toISOString(),
      erasureDueAt: new Date(t.now() + 30 * 86_400_000).toISOString(),
    });
    const answers = await withActor(
      urlConnect(must(URL)),
      { kind: "system" },
      async (db) =>
        (
          await db.query(
            `select 1 from orders.outbox where type = 'privacy.erasure_completed'
           and envelope->'data'->>'userId' = $1`,
            [b.userId],
          )
        ).rows,
    );
    expect(answers).toEqual([]);
    const saved = must(await t.store.tx({ kind: "system" }, (tx) => tx.booking(b.id)));
    expect(saved.eraseAfter).toBeDefined();
  });
});
