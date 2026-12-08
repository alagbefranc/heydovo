import { walletPaymentsEvents } from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import { AUTO_SET_OFF_AFTER_MS, AUTO_STAFF_ID, AUTO_START_AFTER_MS } from "../src/auto";
import {
  bookingDraft,
  key,
  meta,
  MINUTE,
  must,
  refusal,
  SLOT,
  setup,
  staff,
  STAFF_A,
  USER,
} from "./helpers";
import type { DraftOut, T } from "./helpers";

/**
 * Order-booking B, the pro's steps (Task 3 item 5; D-166 items 6, 7, 10, 22; D-169 item 2; D-179):
 * on the way, started, the customer's no-show and the pro's own cancel through the vendor door,
 * each with its staff id and door (0029 `status_events_vendor`) and its event through the outbox;
 * DONE never from the vendor door; staging's seed plumber advancing on its own.
 */
const SWEEP = "00000000-0000-7000-8000-000000000099";
const SLOT_START = Date.parse(SLOT.startsAt);
const GRACE = 15 * MINUTE;

const booking = (t: T, id: string) => must(t.memory.state.bookings.find((b) => b.id === id));
const history = (t: T, id: string) => t.memory.state.statusEvents.filter((e) => e.refId === id);

async function booked(t: T): Promise<DraftOut> {
  const d = await bookingDraft(t);
  await t.h.requestBookingConfirmation(
    { draftId: d.draftId, summaryHash: d.summaryHash, idempotencyKey: key("yes") },
    meta(),
  );
  await t.deliver(walletPaymentsEvents["payment.succeeded"], {
    userId: USER,
    refType: "booking",
    refId: d.draftId,
    amountCents: d.totals.totalCents,
    method: "link",
  });
  await t.deliver(walletPaymentsEvents["hold.created"], {
    holdId: HOLD,
    userId: USER,
    refType: "booking",
    refId: d.draftId,
    amountCents: d.totals.totalCents,
  });
  expect(booking(t, d.draftId).status).toBe("BOOKED");
  return d;
}
const HOLD = "00000000-0000-7000-8000-0000000000f8";

const step = (
  t: T,
  d: DraftOut,
  status: string,
  extra: Record<string, unknown> = {},
  actor: ReturnType<typeof staff> = staff(),
) =>
  t.h.updateBookingStatus(
    { ref: d.ref, status, actor, idempotencyKey: key(status), ...extra },
    meta(),
  );
const noShow = (arrivedAt: number) => ({
  noShow: { missedBy: "customer", arrivedAt: new Date(arrivedAt).toISOString() },
});
const onTheWay = async (t: T) => {
  const d = await booked(t);
  await step(t, d, "ON_THE_WAY");
  return d;
};
const captures = (t: T) => t.calls(t.fakes.wallet, "capture");
const refunds = (t: T) => t.calls(t.fakes.wallet, "refund");

describe("on the way and started, through the vendor door", () => {
  it("BOOKED to ON_THE_WAY: the staff member and door recorded, booking.on_the_way by the vendor", async () => {
    const t = setup();
    const d = await booked(t);
    expect(await step(t, d, "ON_THE_WAY", {}, staff(STAFF_A, "sms"))).toEqual({
      ref: d.ref,
      status: "ON_THE_WAY",
    });
    expect(booking(t, d.draftId).status).toBe("ON_THE_WAY");
    expect(history(t, d.draftId).at(-1)).toMatchObject({
      from: "BOOKED",
      to: "ON_THE_WAY",
      actorKind: "vendor",
      staffId: STAFF_A,
      via: "sms",
    });
    const [event] = t.events("booking.on_the_way");
    expect(event?.data).toEqual({ bookingId: d.draftId, ref: d.ref });
    expect(event?.actor).toEqual({ kind: "vendor", id: STAFF_A, via: "sms" });
  });

  it("ON_THE_WAY to STARTED: booking.started once; a retry with the same key answers the same and changes nothing", async () => {
    const t = setup();
    const d = await onTheWay(t);
    const input = { ref: d.ref, status: "STARTED", actor: staff(), idempotencyKey: key() };
    expect(await t.h.updateBookingStatus(input, meta())).toEqual({ ref: d.ref, status: "STARTED" });
    expect(await t.h.updateBookingStatus(input, meta())).toEqual({ ref: d.ref, status: "STARTED" });
    expect(t.events("booking.started")).toHaveLength(1);
    expect(history(t, d.draftId).filter((e) => e.to === "STARTED")).toHaveLength(1);
  });

  it("out of order: STARTED before setting off, a second ON_THE_WAY: INVALID_TRANSITION with the state now and who got there", async () => {
    const t = setup();
    const d = await booked(t);
    expect((await refusal(step(t, d, "STARTED"))).code).toBe("INVALID_TRANSITION");
    await step(t, d, "ON_THE_WAY");
    const again = await refusal(step(t, d, "ON_THE_WAY"));
    expect(again).toMatchObject({
      code: "INVALID_TRANSITION",
      details: { current: "ON_THE_WAY", ref: d.ref, via: "portal" },
    });
    expect(t.events("booking.on_the_way")).toHaveLength(1);
  });

  it("before payment nothing moves: a booking awaiting payment cannot be set off", async () => {
    const t = setup();
    const d = await bookingDraft(t);
    expect((await refusal(step(t, d, "ON_THE_WAY"))).code).toBe("INVALID_TRANSITION");
    expect(booking(t, d.draftId).status).toBe("SUMMARY_SHOWN");
  });

  it("DONE never from the vendor door (D-166 item 22), whatever the state", async () => {
    const t = setup();
    const d = await onTheWay(t);
    expect((await refusal(step(t, d, "DONE"))).code).toBe("INVALID_TRANSITION");
    await step(t, d, "STARTED");
    expect((await refusal(step(t, d, "DONE"))).code).toBe("INVALID_TRANSITION");
    expect(booking(t, d.draftId).status).toBe("STARTED");
    // Even where the machine has DONE next (the final price approved, order-booking C).
    booking(t, d.draftId).status = "FINAL_APPROVED";
    expect(await refusal(step(t, d, "DONE"))).toMatchObject({
      code: "INVALID_TRANSITION",
      details: { current: "FINAL_APPROVED", ref: d.ref },
    });
    expect(booking(t, d.draftId).status).toBe("FINAL_APPROVED");
  });

  it("another trade's booking or an unknown ref: NOT_FOUND; a trade not approved: FORBIDDEN; nothing changed", async () => {
    const t = setup();
    const d = await booked(t);
    const other = { ...staff(), vendorId: "00000000-0000-7000-8000-0000000000b9" };
    expect((await refusal(step(t, d, "ON_THE_WAY", {}, other))).code).toBe("NOT_FOUND");
    expect((await refusal(step(t, { ...d, ref: "B000000" }, "ON_THE_WAY"))).code).toBe("NOT_FOUND");
    const paused = staff(STAFF_A, "portal", "paused");
    expect((await refusal(step(t, d, "ON_THE_WAY", {}, paused))).code).toBe("FORBIDDEN");
    expect(booking(t, d.draftId).status).toBe("BOOKED");
    expect(t.events("booking.on_the_way")).toEqual([]);
  });

  it("BOOKINGS_LIFECYCLE_ENABLED off: NOT_FOUND before anything is read, nothing changed", async () => {
    const t = setup();
    const d = await booked(t);
    t.deps.bookingsLifecycle = false;
    expect((await refusal(step(t, d, "ON_THE_WAY"))).code).toBe("NOT_FOUND");
    expect(booking(t, d.draftId).status).toBe("BOOKED");
  });
});

describe("the customer's no-show (D-166 items 6, 7; D-169 item 2)", () => {
  const atGrace = (t: T) => {
    t.advance(SLOT_START + GRACE - t.now());
  };

  it("from ON_THE_WAY at the slot's start plus 15 minutes: NO_SHOW, booking.no_show, the whole total charged with the call-out less commission to the pro", async () => {
    const t = setup();
    const d = await onTheWay(t);
    atGrace(t);
    const arrivedAt = SLOT_START + 2 * MINUTE;
    expect(await step(t, d, "NO_SHOW", noShow(arrivedAt))).toEqual({
      ref: d.ref,
      status: "NO_SHOW",
    });
    expect(history(t, d.draftId).at(-1)).toMatchObject({
      from: "ON_THE_WAY",
      to: "NO_SHOW",
      actorKind: "vendor",
      staffId: STAFF_A,
      via: "portal",
    });
    expect(t.events("booking.no_show").map((e) => e.data)).toEqual([
      {
        bookingId: d.draftId,
        ref: d.ref,
        by: "user",
        arrivedAt: new Date(arrivedAt).toISOString(),
        graceEndsAt: new Date(SLOT_START + GRACE).toISOString(),
      },
    ]);
    // Call-out 99.00 + 12% tax, the 2.50 fee + 12% tax = 113.68; commission 8% of 99.00.
    expect(d.totals.totalCents).toBe(11_368);
    expect(captures(t)).toEqual([
      {
        holdId: HOLD,
        idempotencyKey: `${d.draftId}:capture`,
        splits: {
          vendorId: booking(t, d.draftId).vendorId,
          itemsSubtotalCents: 9_900,
          vendorCollectedTaxCents: 1_188,
          platformRemittedItemsTaxCents: 0,
          commissionBps: 800,
          commissionCents: 792,
          serviceFeeCents: 250,
          feesTaxCents: 30,
          deliveryFeeShownCents: 0,
        },
      },
    ]);
    expect(refunds(t)).toEqual([]);
    expect(booking(t, d.draftId).settlements.find((s) => s.kind === "capture")?.done).toBe(true);
    // The slot stays booked (its time was used): nothing released.
    expect(t.calls(t.fakes.vendors, "releaseSlot")).toEqual([]);
  });

  it("1 ms before the grace ends: INVALID_TRANSITION, nothing charged", async () => {
    const t = setup();
    const d = await onTheWay(t);
    t.advance(SLOT_START + GRACE - 1 - t.now());
    const r = await refusal(step(t, d, "NO_SHOW", noShow(SLOT_START)));
    expect(r.code).toBe("INVALID_TRANSITION");
    expect(booking(t, d.draftId).status).toBe("ON_THE_WAY");
    expect(captures(t)).toEqual([]);
  });

  it("only from ON_THE_WAY: from BOOKED and from STARTED it is INVALID_TRANSITION", async () => {
    const t = setup();
    const d = await booked(t);
    atGrace(t);
    expect((await refusal(step(t, d, "NO_SHOW", noShow(SLOT_START)))).code).toBe(
      "INVALID_TRANSITION",
    );
    await step(t, d, "ON_THE_WAY");
    await step(t, d, "STARTED");
    expect((await refusal(step(t, d, "NO_SHOW", noShow(SLOT_START)))).code).toBe(
      "INVALID_TRANSITION",
    );
    expect(captures(t)).toEqual([]);
  });

  it("without its details, or an arrival in the future or before the pro set off: VALIDATION_FAILED", async () => {
    const t = setup();
    const d = await onTheWay(t);
    const setOff = t.now();
    atGrace(t);
    expect((await refusal(step(t, d, "NO_SHOW"))).code).toBe("VALIDATION_FAILED");
    expect((await refusal(step(t, d, "NO_SHOW", noShow(t.now() + 1)))).code).toBe(
      "VALIDATION_FAILED",
    );
    expect((await refusal(step(t, d, "NO_SHOW", noShow(setOff - 1)))).code).toBe(
      "VALIDATION_FAILED",
    );
    expect(booking(t, d.draftId).status).toBe("ON_THE_WAY");
    expect(captures(t)).toEqual([]);
  });

  it("by a plain text: FORBIDDEN (it keeps the customer's money: a tap or the dashboard, D-074)", async () => {
    const t = setup();
    const d = await onTheWay(t);
    atGrace(t);
    const sms = staff(STAFF_A, "sms");
    expect((await refusal(step(t, d, "NO_SHOW", noShow(SLOT_START), sms))).code).toBe("FORBIDDEN");
    expect(await step(t, d, "NO_SHOW", noShow(SLOT_START), staff(STAFF_A, "link"))).toMatchObject({
      status: "NO_SHOW",
    });
  });

  it("the charge waits for the payment's hold, and the sweep takes it once known", async () => {
    const t = setup();
    const d = await bookingDraft(t);
    await t.h.requestBookingConfirmation(
      { draftId: d.draftId, summaryHash: d.summaryHash, idempotencyKey: key("yes") },
      meta(),
    );
    await t.deliver(walletPaymentsEvents["payment.succeeded"], {
      userId: USER,
      refType: "booking",
      refId: d.draftId,
      amountCents: d.totals.totalCents,
      method: "link",
    });
    await step(t, d, "ON_THE_WAY");
    atGrace(t);
    await step(t, d, "NO_SHOW", noShow(SLOT_START));
    expect(captures(t)).toEqual([]);
    await t.deliver(walletPaymentsEvents["hold.created"], {
      holdId: HOLD,
      userId: USER,
      refType: "booking",
      refId: d.draftId,
      amountCents: d.totals.totalCents,
    });
    await t.h.runDue(SWEEP);
    expect(captures(t).map((c) => c["holdId"])).toEqual([HOLD]);
    await t.h.runDue(SWEEP);
    expect(captures(t)).toHaveLength(1);
  });
});

describe("the pro's own cancel (D-173 item 5: a pro cancels through the vendor door)", () => {
  it("from BOOKED: VENDOR_CANCELLED, everything back (vendor_declined), booking.cancelled by the vendor, the slot released after", async () => {
    const t = setup();
    const d = await booked(t);
    expect(await step(t, d, "VENDOR_CANCELLED")).toEqual({
      ref: d.ref,
      status: "VENDOR_CANCELLED",
    });
    expect(history(t, d.draftId).at(-1)).toMatchObject({
      from: "BOOKED",
      to: "VENDOR_CANCELLED",
      actorKind: "vendor",
      staffId: STAFF_A,
    });
    expect(refunds(t)).toEqual([
      expect.objectContaining({
        amountCents: d.totals.totalCents,
        reasonKind: "vendor_declined",
        idempotencyKey: `${d.draftId}:refund`,
      }),
    ]);
    const [event] = t.events("booking.cancelled");
    expect(event?.data).toMatchObject({
      by: "vendor",
      refundCents: d.totals.totalCents,
      late: false,
    });
    expect(event?.actor).toEqual({ kind: "vendor", id: STAFF_A, via: "portal" });
    expect(t.calls(t.fakes.vendors, "releaseSlot")).toEqual([
      expect.objectContaining({ bookingId: d.draftId }),
    ]);
  });

  it("from ON_THE_WAY too; once started: INVALID_TRANSITION, nothing given back", async () => {
    const t = setup();
    const d = await onTheWay(t);
    await step(t, d, "VENDOR_CANCELLED");
    expect(booking(t, d.draftId).status).toBe("VENDOR_CANCELLED");
    const t2 = setup();
    const d2 = await onTheWay(t2);
    await step(t2, d2, "STARTED");
    expect((await refusal(step(t2, d2, "VENDOR_CANCELLED"))).code).toBe("INVALID_TRANSITION");
    expect(refunds(t2)).toEqual([]);
  });
});

describe("staging's seed plumber advances on its own (D-166 item 10; D-179)", () => {
  const listed = (t: T) => {
    t.deps.autoAcceptVendorIds = [must(t.memory.state.bookings[0]).vendorId];
  };

  it(`on the way ${String(AUTO_SET_OFF_AFTER_MS / MINUTE)} minutes after BOOKED (with its ETA), started ${String(AUTO_START_AFTER_MS / MINUTE)} minutes later, each once`, async () => {
    const t = setup();
    const d = await booked(t);
    listed(t);
    t.advance(AUTO_SET_OFF_AFTER_MS - 1);
    await t.h.runDue(SWEEP);
    expect(booking(t, d.draftId).status).toBe("BOOKED");
    t.advance(1);
    await t.h.runDue(SWEEP);
    expect(booking(t, d.draftId).status).toBe("ON_THE_WAY");
    expect(history(t, d.draftId).at(-1)).toMatchObject({ staffId: AUTO_STAFF_ID, via: "portal" });
    expect(t.events("booking.on_the_way").map((e) => e.data)).toEqual([
      {
        bookingId: d.draftId,
        ref: d.ref,
        etaAt: new Date(t.now() + AUTO_START_AFTER_MS).toISOString(),
      },
    ]);
    t.advance(AUTO_START_AFTER_MS - 1);
    await t.h.runDue(SWEEP);
    expect(booking(t, d.draftId).status).toBe("ON_THE_WAY");
    t.advance(1);
    await t.h.runDue(SWEEP);
    expect(booking(t, d.draftId).status).toBe("STARTED");
    await t.h.runDue(SWEEP);
    expect(t.events("booking.on_the_way")).toHaveLength(1);
    expect(t.events("booking.started")).toHaveLength(1);
    // Never a no-show or anything that moves money.
    expect(captures(t)).toEqual([]);
  });

  it("an unlisted trade, the flag off, a trade not approved, or a pro who set off himself: left alone", async () => {
    const unlisted = setup();
    const a = await booked(unlisted);
    unlisted.advance(AUTO_SET_OFF_AFTER_MS);
    await unlisted.h.runDue(SWEEP);
    expect(booking(unlisted, a.draftId).status).toBe("BOOKED");

    const off = setup();
    const b = await booked(off);
    listed(off);
    off.deps.bookingsLifecycle = false;
    off.advance(AUTO_SET_OFF_AFTER_MS);
    await off.h.runDue(SWEEP);
    expect(booking(off, b.draftId).status).toBe("BOOKED");

    const paused = setup();
    const c = await booked(paused);
    listed(paused);
    paused.control.vendorStatus = "paused";
    paused.advance(AUTO_SET_OFF_AFTER_MS);
    await paused.h.runDue(SWEEP);
    expect(booking(paused, c.draftId).status).toBe("BOOKED");

    const person = setup();
    const e = await onTheWay(person);
    listed(person);
    person.advance(AUTO_START_AFTER_MS);
    await person.h.runDue(SWEEP);
    expect(booking(person, e.draftId).status).toBe("ON_THE_WAY");

    // Passed by quietly: no refused step logged each minute.
    for (const t of [unlisted, off, paused, person]) {
      expect(t.lines.filter((l) => l.includes("sweep step failed"))).toEqual([]);
    }
  });
});
