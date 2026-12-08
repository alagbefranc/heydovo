import { userServiceEvents, walletPaymentsEvents } from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import { postgresStore, urlConnect, withActor } from "../../src/db";
import { HOLD_CANCEL_AFTER_MS } from "../../src/deadline";
import { uuidv7 } from "../../src/lib/ids";
import { retain } from "../../src/privacy";
import type { BookingRow } from "../../src/store";
import { bookingDraft, key, meta, must, refusal, SLOT, staff, STAFF_A, USER } from "../helpers";
import type { DraftOut } from "../helpers";
import { pgSetup, URL } from "./real";
import type { PgT } from "./real";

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

/**
 * A booking's life on the real store (PR #136 review F7): the payment's marker in `settlements`,
 * the cancel, the hold deadline, the refund the sweep takes and the erasure sweep, each saved and
 * evented as `svc_orders_app` under 0029 and 0033's constraints and policies. The services called
 * are test/helpers.ts stand-ins; the logic is test/bookings.test.ts's.
 */
const SWEEP = "00000000-0000-7000-8000-000000000099";
const SYSTEM = { kind: "system" } as const;
const DAY = 86_400_000;

const stored = async (t: PgT, id: string) => must(await t.store.tx(SYSTEM, (tx) => tx.booking(id)));
const history = (t: PgT, id: string) => t.store.tx(SYSTEM, (tx) => tx.statusEvents("booking", id));
const bookingOutbox = (t: PgT, id: string, type: string) =>
  t.sql<{ envelope: { data: Record<string, unknown> } }>(
    `select envelope from orders.outbox where envelope->'data'->>'bookingId' = $1 and type = $2
     order by id`,
    [id, type],
  );
const payBooking = (t: PgT, d: DraftOut) =>
  t.deliver(walletPaymentsEvents["payment.succeeded"], {
    userId: USER,
    refType: "booking",
    refId: d.draftId,
    amountCents: d.totals.totalCents,
    method: "link",
  });
async function awaitingPg(t: PgT): Promise<DraftOut> {
  const d = await bookingDraft(t);
  await t.h.requestBookingConfirmation(
    { draftId: d.draftId, summaryHash: d.summaryHash, idempotencyKey: key("yes") },
    meta(),
  );
  return d;
}
const cancelPg = (t: PgT, d: DraftOut, by: string) =>
  t.h.cancel(
    { refId: d.draftId, by, reason: "plans changed", confirm: true, idempotencyKey: key("c") },
    meta(),
  );

pg("a booking's life on the real store (PR #136 review F1, F2, F7)", () => {
  it("paid while vendor-service is down: the marker saved and listed for the sweep, then BOOKED once it answers", async () => {
    const t = pgSetup();
    const d = await awaitingPg(t);
    t.control.holdRefusal = "UNAVAILABLE";
    await payBooking(t, d);
    const paid = await stored(t, d.draftId);
    expect(paid.status).toBe("AWAITING_PAYMENT");
    expect(paid.settlements).toEqual([
      expect.objectContaining({ key: `${d.draftId}:paid`, kind: "slot_check" }),
    ]);
    const open = await t.store.tx(SYSTEM, (tx) => tx.openBookings(100_000, undefined));
    expect(open.map((b) => b.id)).toContain(d.draftId);
    t.control.holdRefusal = undefined;
    t.advance(31 * 60_000);
    await t.h.runDue(SWEEP);
    expect((await stored(t, d.draftId)).status).toBe("BOOKED");
    expect(await bookingOutbox(t, d.draftId, "booking.confirmed")).toHaveLength(1);
  });

  it("the customer's free cancel: CANCELLED by the user, booking.cancelled once, the refund taken and marked done", async () => {
    const t = pgSetup();
    const d = await awaitingPg(t);
    await payBooking(t, d);
    expect(await cancelPg(t, d, "user")).toMatchObject({ cancelled: true });
    const row = await stored(t, d.draftId);
    expect(row.status).toBe("CANCELLED");
    expect(row.settlements.find((s) => s.kind === "refund")).toMatchObject({
      key: `${d.draftId}:refund`,
      done: true,
    });
    expect((await history(t, d.draftId)).at(-1)).toMatchObject({
      from: "BOOKED",
      to: "CANCELLED",
      actorKind: "user",
    });
    const out = await bookingOutbox(t, d.draftId, "booking.cancelled");
    expect(out.map((e) => e.envelope.data)).toEqual([
      expect.objectContaining({ by: "user", refundCents: d.totals.totalCents }),
    ]);
  });

  it("the vendor's cancel is refused before anything is written (0029 status_events_vendor needs its staff and door)", async () => {
    const t = pgSetup();
    const d = await awaitingPg(t);
    await payBooking(t, d);
    expect((await refusal(cancelPg(t, d, "vendor"))).code).toBe("INVALID_TRANSITION");
    expect((await stored(t, d.draftId)).status).toBe("BOOKED");
    expect(await bookingOutbox(t, d.draftId, "booking.cancelled")).toEqual([]);
  });

  it("a refund that fails for now stays pending on the sweep's list, and the sweep takes it", async () => {
    const t = pgSetup();
    const d = await awaitingPg(t);
    await payBooking(t, d);
    t.fakes.wallet.failNext("refund", { code: "UNAVAILABLE" });
    t.fakes.wallet.failNext("refund", { code: "UNAVAILABLE" });
    await cancelPg(t, d, "staff");
    expect((await stored(t, d.draftId)).settlements.find((s) => s.kind === "refund")?.done).toBe(
      undefined,
    );
    const open = await t.store.tx(SYSTEM, (tx) => tx.openBookings(100_000, undefined));
    expect(open.map((b) => b.id)).toContain(d.draftId);
    await t.h.runDue(SWEEP);
    expect((await stored(t, d.draftId)).settlements.find((s) => s.kind === "refund")?.done).toBe(
      true,
    );
  });

  it("the hold deadline: BOOKED 1 ms before 6 days after BOOKED, then CANCELLED as system with booking.cancelled", async () => {
    const t = pgSetup();
    const d = await awaitingPg(t);
    await payBooking(t, d);
    const bookedAt = must((await history(t, d.draftId)).find((e) => e.to === "BOOKED")).at;
    t.advance(bookedAt.getTime() + HOLD_CANCEL_AFTER_MS - 1 - t.now());
    await t.h.runDue(SWEEP);
    expect((await stored(t, d.draftId)).status).toBe("BOOKED");
    t.advance(1);
    await t.h.runDue(SWEEP);
    expect((await stored(t, d.draftId)).status).toBe("CANCELLED");
    expect((await history(t, d.draftId)).at(-1)).toMatchObject({
      from: "BOOKED",
      to: "CANCELLED",
      actorKind: "system",
      reason: "hold_deadline",
    });
    expect(await bookingOutbox(t, d.draftId, "booking.cancelled")).toHaveLength(1);
  });

  it("the erasure sweep: a closed booking's snapshot nulled past its windows, then the customer answered", async () => {
    const t = pgSetup();
    const b = { ...booking(), status: "CANCELLED" };
    b.createdAt = new Date("2026-01-01T00:00:00.000Z");
    b.updatedAt = new Date("2026-01-01T00:00:01.000Z");
    b.summaryShownAt = new Date("2026-01-01T00:00:00.500Z");
    await t.store.tx({ kind: "user", userId: b.userId }, (tx) => tx.insertBooking(b), "write");
    await t.deliver(userServiceEvents["user.closed"], {
      userId: b.userId,
      mode: "delete",
      closedAt: new Date(t.now()).toISOString(),
      erasureDueAt: new Date(t.now() + 30 * DAY).toISOString(),
    });
    // Its erasure date reached (its last change is far past the windows already).
    await t.store.tx(
      SYSTEM,
      async (tx) => {
        const locked = must(await tx.booking(b.id, true));
        locked.eraseAfter = new Date(t.now() - DAY);
        await tx.saveBooking(locked);
      },
      "write",
    );
    await retain(t.deps, uuidv7());
    expect(await read(b.id)).toMatchObject({ address: null, notes: null, photo_keys: [] });
    const answers = await t.sql(
      `select 1 from orders.outbox where type = 'privacy.erasure_completed'
       and envelope->'data'->>'userId' = $1`,
      [b.userId],
    );
    expect(answers).toHaveLength(1);
  });
});

/** Saves `change` on the booking's row as the system would, in its own transaction. */
const setRow = (t: PgT, id: string, change: (b: BookingRow) => void) =>
  t.store.tx(
    SYSTEM,
    async (tx) => {
      const locked = must(await tx.booking(id, true));
      change(locked);
      await tx.saveBooking(locked);
    },
    "write",
  );
const codedLines = (t: PgT, code: string) =>
  t.lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l["code"] === code);

pg("the PR #136 follow-up on the real store (N1 to N4; review F3)", () => {
  it("N1: a cancel releases the slot only after its commit, naming the slot and the booking", async () => {
    const t = pgSetup();
    const d = await awaitingPg(t);
    await payBooking(t, d);
    const seen: unknown[] = [];
    const vendors = t.deps.clients.vendors as unknown as {
      releaseSlot: (...a: unknown[]) => unknown;
    };
    const inner = vendors.releaseSlot.bind(vendors);
    vendors.releaseSlot = async (...a: unknown[]) => {
      // Read in a transaction of its own: only what has committed.
      seen.push(
        (await stored(t, d.draftId)).status,
        (await bookingOutbox(t, d.draftId, "booking.cancelled")).length,
      );
      return inner(...a);
    };
    expect(await cancelPg(t, d, "user")).toMatchObject({ cancelled: true });
    expect(seen).toEqual(["CANCELLED", 1]);
    expect(t.calls(t.fakes.vendors, "releaseSlot")).toEqual([
      expect.objectContaining({ slotId: t.control.slotId, bookingId: d.draftId }),
    ]);
  });

  it("N1: vendor-service down at the cancel: CANCELLED and refunded on the real store all the same", async () => {
    const t = pgSetup();
    const d = await awaitingPg(t);
    await payBooking(t, d);
    t.control.releaseRefusal = "UNAVAILABLE";
    expect(await cancelPg(t, d, "user")).toMatchObject({ cancelled: true });
    const row = await stored(t, d.draftId);
    expect(row.status).toBe("CANCELLED");
    expect(row.settlements.find((s) => s.kind === "refund")).toMatchObject({ done: true });
    expect(await bookingOutbox(t, d.draftId, "booking.cancelled")).toHaveLength(1);
  });

  it("N2: the flag off, a draft is UNAVAILABLE and nothing is written", async () => {
    const t = pgSetup();
    const count = async () =>
      (await t.sql<{ n: number }>("select count(*)::int as n from orders.bookings", []))[0]?.n;
    const before = must(await count());
    t.deps.bookingsLifecycle = false;
    expect((await refusal(bookingDraft(t))).code).toBe("UNAVAILABLE");
    expect(await count()).toBe(before);
    t.deps.bookingsLifecycle = true;
    await bookingDraft(t);
    expect(await count()).toBe(before + 1);
  });

  it("N4 (review F2): CANCELLED with its payment unchecked: one refund under {id}:refund, saved and taken", async () => {
    const t = pgSetup();
    const d = await awaitingPg(t);
    t.control.holdRefusal = "UNAVAILABLE";
    await payBooking(t, d);
    await setRow(t, d.draftId, (b) => {
      b.status = "CANCELLED";
    });
    t.control.holdRefusal = undefined;
    await t.h.runDue(SWEEP);
    const row = await stored(t, d.draftId);
    expect(row.settlements).toEqual([
      expect.objectContaining({ kind: "slot_check", done: true }),
      expect.objectContaining({ key: `${d.draftId}:refund`, kind: "refund", done: true }),
    ]);
    await t.h.runDue(SWEEP);
    expect(t.calls(t.fakes.wallet, "refund").filter((r) => r["refId"] === d.draftId)).toHaveLength(
      1,
    );
  });

  it("N4 (review F2): COMPLETED with its marker open: nothing refunded, the marker kept open, ops told", async () => {
    const t = pgSetup();
    const d = await awaitingPg(t);
    t.control.holdRefusal = "UNAVAILABLE";
    await payBooking(t, d);
    await setRow(t, d.draftId, (b) => {
      b.status = "COMPLETED";
    });
    await t.h.runDue(SWEEP);
    const row = await stored(t, d.draftId);
    expect(row.settlements).toEqual([expect.objectContaining({ kind: "slot_check" })]);
    expect(row.settlements[0]?.done).toBeUndefined();
    expect(t.calls(t.fakes.wallet, "refund").filter((r) => r["refId"] === d.draftId)).toEqual([]);
    expect(
      codedLines(t, "paid_marker_open_unexpected").filter((l) => l["bookingId"] === d.draftId),
    ).toEqual([expect.objectContaining({ level: "error", bookingId: d.draftId })]);
    // Left for staff: closed by hand here, so the shared database's later sweeps pass it by.
    await setRow(t, d.draftId, (b) => {
      for (const s of b.settlements) s.done = true;
    });
  });

  it("N3 (review F4): the hour told is saved on the marker, so the next sweep in that hour says nothing", async () => {
    const t = pgSetup();
    const d = await awaitingPg(t);
    t.control.holdRefusal = "UNAVAILABLE";
    await payBooking(t, d);
    t.advance(16 * 60_000);
    await t.h.runDue(SWEEP);
    expect((await stored(t, d.draftId)).settlements[0]).toMatchObject({ alertedHour: 0 });
    t.advance(60_000);
    await t.h.runDue(SWEEP);
    expect(
      codedLines(t, "paid_booking_unconfirmed").filter((l) => l["bookingId"] === d.draftId),
    ).toHaveLength(1);
  });
});

/** Order-booking B (D-179): the pro's steps as the vendor, under the vendor's RLS. */
const PRO_HOLD = "00000000-0000-7000-8000-0000000000f9";
const proStep = (
  t: PgT,
  d: DraftOut,
  status: string,
  extra: Record<string, unknown> = {},
  actor = staff(),
) =>
  t.h.updateBookingStatus(
    { ref: d.ref, status, actor, idempotencyKey: key(status), ...extra },
    meta(),
  );
async function bookedPg(t: PgT): Promise<DraftOut> {
  const d = await awaitingPg(t);
  await payBooking(t, d);
  await t.deliver(walletPaymentsEvents["hold.created"], {
    holdId: PRO_HOLD,
    userId: USER,
    refType: "booking",
    refId: d.draftId,
    amountCents: d.totals.totalCents,
  });
  return d;
}
const SLOT_START = Date.parse(SLOT.startsAt);
const GRACE_END = SLOT_START + 15 * 60_000;
/** A pro sets off no earlier than 2 hours before the slot (PR #148 review M1). */
const toWindow = (t: PgT) => {
  t.advance(SLOT_START - 120 * 60_000 - t.now());
};
const noShowAt = (arrivedAt = SLOT_START) => ({
  noShow: { missedBy: "customer", arrivedAt: new Date(arrivedAt).toISOString() },
});
async function onTheWayPg(t: PgT): Promise<DraftOut> {
  const d = await bookedPg(t);
  toWindow(t);
  await proStep(t, d, "ON_THE_WAY");
  return d;
}
/** This booking's captures only: the sweep also ends other tests' started bookings (shared DB). */
const proCaptures = (t: PgT, d: DraftOut) =>
  t
    .calls(t.fakes.wallet, "capture")
    .filter((c) => c["holdId"] === PRO_HOLD && c["idempotencyKey"] === `${d.draftId}:capture`);
const proRefunds = (t: PgT, d: DraftOut) =>
  t.calls(t.fakes.wallet, "refund").filter((c) => c["idempotencyKey"] === `${d.draftId}:refund`);

pg("the pro's steps on the real store (order-booking B, D-179)", () => {
  it("on the way and started as the vendor: each status event with its staff member and door (0029 status_events_vendor), each event once in the outbox", async () => {
    const t = pgSetup();
    const d = await bookedPg(t);
    toWindow(t);
    await proStep(t, d, "ON_THE_WAY", {}, staff(STAFF_A, "whatsapp"));
    await proStep(t, d, "STARTED");
    expect((await stored(t, d.draftId)).status).toBe("STARTED");
    expect((await history(t, d.draftId)).slice(-2)).toEqual([
      expect.objectContaining({
        from: "BOOKED",
        to: "ON_THE_WAY",
        actorKind: "vendor",
        staffId: STAFF_A,
        via: "whatsapp",
      }),
      expect.objectContaining({ from: "ON_THE_WAY", to: "STARTED", actorKind: "vendor" }),
    ]);
    expect(await bookingOutbox(t, d.draftId, "booking.on_the_way")).toHaveLength(1);
    expect(await bookingOutbox(t, d.draftId, "booking.started")).toHaveLength(1);
  });

  it("another trade cannot see it (RLS): NOT_FOUND, nothing written", async () => {
    const t = pgSetup();
    const d = await bookedPg(t);
    const other = { ...staff(), vendorId: uuidv7() };
    expect((await refusal(proStep(t, d, "ON_THE_WAY", {}, other))).code).toBe("NOT_FOUND");
    expect((await stored(t, d.draftId)).status).toBe("BOOKED");
  });

  it("the customer's no-show: NO_SHOW, the capture saved and taken under its key, booking.no_show in the outbox", async () => {
    const t = pgSetup();
    const d = await onTheWayPg(t);
    t.advance(GRACE_END - t.now());
    const arrivedAt = new Date(SLOT_START).toISOString();
    await proStep(t, d, "NO_SHOW", noShowAt());
    const row = await stored(t, d.draftId);
    expect(row.status).toBe("NO_SHOW");
    expect(row.settlements.find((s) => s.kind === "capture")).toMatchObject({
      key: `${d.draftId}:capture`,
      holdId: PRO_HOLD,
      done: true,
    });
    const taken = t.calls(t.fakes.wallet, "capture").filter((c) => c["holdId"] === PRO_HOLD);
    expect(taken).toHaveLength(1);
    const out = await bookingOutbox(t, d.draftId, "booking.no_show");
    expect(out.map((e) => e.envelope.data)).toEqual([
      expect.objectContaining({ by: "user", arrivedAt }),
    ]);
  });

  it("the pro's cancel: VENDOR_CANCELLED by the vendor, everything back, booking.cancelled by the vendor", async () => {
    const t = pgSetup();
    const d = await bookedPg(t);
    await proStep(t, d, "VENDOR_CANCELLED");
    const row = await stored(t, d.draftId);
    expect(row.status).toBe("VENDOR_CANCELLED");
    expect(row.settlements.find((s) => s.kind === "refund")).toMatchObject({
      key: `${d.draftId}:refund`,
      reasonKind: "vendor_declined",
      done: true,
    });
    expect((await history(t, d.draftId)).at(-1)).toMatchObject({
      to: "VENDOR_CANCELLED",
      actorKind: "vendor",
      staffId: STAFF_A,
    });
    const out = await bookingOutbox(t, d.draftId, "booking.cancelled");
    expect(out.map((e) => e.envelope.data)).toEqual([
      expect.objectContaining({ by: "vendor", refundCents: d.totals.totalCents }),
    ]);
  });
});

pg("the no-show's races on the real store (PR #148 review L1)", () => {
  it("a cancel after NO_SHOW, the customer's or staff's: INVALID_TRANSITION, nothing given back", async () => {
    const t = pgSetup();
    const d = await onTheWayPg(t);
    t.advance(GRACE_END - t.now());
    await proStep(t, d, "NO_SHOW", noShowAt());
    expect((await refusal(cancelPg(t, d, "user"))).code).toBe("INVALID_TRANSITION");
    expect((await refusal(cancelPg(t, d, "staff"))).code).toBe("INVALID_TRANSITION");
    expect((await stored(t, d.draftId)).status).toBe("NO_SHOW");
    expect(proRefunds(t, d)).toEqual([]);
    expect(await bookingOutbox(t, d.draftId, "booking.cancelled")).toEqual([]);
    expect(proCaptures(t, d)).toHaveLength(1);
  });

  it("two NO_SHOWs at once under different keys: one wins, the other INVALID_TRANSITION; the winner's key replays; one capture, one event", async () => {
    const t = pgSetup();
    const d = await onTheWayPg(t);
    t.advance(GRACE_END - t.now());
    const input = (k: string) => ({
      ref: d.ref,
      status: "NO_SHOW",
      actor: staff(),
      idempotencyKey: k,
      ...noShowAt(),
    });
    const keys = [key("ns"), key("ns")];
    const results = await Promise.allSettled(
      keys.map((k) => t.h.updateBookingStatus(input(k), meta())),
    );
    const won = results.findIndex((r) => r.status === "fulfilled");
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const lost = must(results.find((r) => r.status === "rejected"));
    expect(lost.reason).toMatchObject({
      code: "INVALID_TRANSITION",
      details: { current: "NO_SHOW" },
    });
    expect(await t.h.updateBookingStatus(input(must(keys[won])), meta())).toEqual({
      ref: d.ref,
      status: "NO_SHOW",
    });
    expect(proCaptures(t, d)).toHaveLength(1);
    expect(await bookingOutbox(t, d.draftId, "booking.no_show")).toHaveLength(1);
    expect((await history(t, d.draftId)).filter((e) => e.to === "NO_SHOW")).toHaveLength(1);
  });

  it("a NO_SHOW after the hold deadline's VENDOR_CANCELLED: INVALID_TRANSITION, nothing charged, refunded once", async () => {
    const t = pgSetup();
    const d = await onTheWayPg(t);
    const bookedAt = must((await history(t, d.draftId)).find((e) => e.to === "BOOKED")).at;
    t.advance(bookedAt.getTime() + HOLD_CANCEL_AFTER_MS - t.now());
    await t.h.runDue(SWEEP);
    expect((await stored(t, d.draftId)).status).toBe("VENDOR_CANCELLED");
    expect((await refusal(proStep(t, d, "NO_SHOW", noShowAt()))).code).toBe("INVALID_TRANSITION");
    expect(proCaptures(t, d)).toEqual([]);
    expect(proRefunds(t, d)).toHaveLength(1);
    expect(await bookingOutbox(t, d.draftId, "booking.no_show")).toEqual([]);
  });

  it("a NO_SHOW racing staff's and the customer's cancel: exactly one outcome, its money once", async () => {
    const t = pgSetup();
    const d = await onTheWayPg(t);
    t.advance(GRACE_END - t.now());
    const results = await Promise.allSettled([
      proStep(t, d, "NO_SHOW", noShowAt()),
      cancelPg(t, d, "staff"),
      cancelPg(t, d, "user"),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const status = (await stored(t, d.draftId)).status;
    expect(["NO_SHOW", "VENDOR_CANCELLED"]).toContain(status);
    const noShowWon = status === "NO_SHOW";
    expect(results[0].status).toBe(noShowWon ? "fulfilled" : "rejected");
    expect(proCaptures(t, d)).toHaveLength(noShowWon ? 1 : 0);
    expect(proRefunds(t, d)).toHaveLength(noShowWon ? 0 : 1);
    expect(await bookingOutbox(t, d.draftId, "booking.no_show")).toHaveLength(noShowWon ? 1 : 0);
    expect(await bookingOutbox(t, d.draftId, "booking.cancelled")).toHaveLength(noShowWon ? 0 : 1);
  });
});
