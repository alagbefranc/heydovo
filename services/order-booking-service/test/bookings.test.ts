import { authSecurityEvents, userServiceEvents, walletPaymentsEvents } from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import { HOLD_CANCEL_AFTER_MS } from "../src/deadline";
import { LEASE_MS } from "../src/lease";
import { ERASE_AFTER_DAYS } from "../src/privacy";
import {
  APPROVAL,
  bookingDraft,
  confirmed,
  draft,
  key,
  meta,
  MINUTE,
  must,
  refusal,
  SLOT,
  setup,
  USER,
} from "./helpers";
import type { DraftOut, T } from "./helpers";

/**
 * Order-booking A, a booking's lifecycle safety (Task 3 PR 4; D-166, D-171 F1/F8, D-173): the slot
 * held per YES and checked again before BOOKED, released only under the booking's lock, money for
 * an ended booking given back, the free cancel, D-165's hold deadline, erasure, and `pin.verified`
 * acted on only for its own purpose.
 */
const SWEEP = "00000000-0000-7000-8000-000000000099";
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const booking = (t: T, id: string) => must(t.memory.state.bookings.find((b) => b.id === id));
const yes = (d: DraftOut) => ({
  draftId: d.draftId,
  summaryHash: d.summaryHash,
  idempotencyKey: key("yes"),
});
const pay = (t: T, d: DraftOut, amountCents = d.totals.totalCents) =>
  t.deliver(walletPaymentsEvents["payment.succeeded"], {
    userId: USER,
    refType: "booking",
    refId: d.draftId,
    amountCents,
    method: "link",
  });
const refunds = (t: T) => t.calls(t.fakes.wallet, "refund");
const holds = (t: T) => t.calls(t.fakes.vendors, "holdSlot");
const releases = (t: T) => t.calls(t.fakes.vendors, "releaseSlot");

async function awaiting(t: T, slot = SLOT): Promise<DraftOut> {
  const d = await bookingDraft(t, slot);
  await t.h.requestBookingConfirmation(yes(d), meta());
  return d;
}

async function booked(t: T, slot = SLOT): Promise<DraftOut> {
  const d = await awaiting(t, slot);
  await pay(t, d);
  expect(booking(t, d.draftId).status).toBe("BOOKED");
  return d;
}

describe("the slot held per YES (PR #133 review F1)", () => {
  it("each YES holds under its own key, so a second YES extends the hold instead of replaying it", async () => {
    const t = setup();
    const d = await bookingDraft(t);
    t.control.linkRefusal = "UNAVAILABLE";
    expect((await refusal(t.h.requestBookingConfirmation(yes(d), meta()))).code).toBe(
      "UNAVAILABLE",
    );
    t.control.linkRefusal = undefined;
    // The wallet's UNAVAILABLE is an unknown outcome: the link's mint lease runs to its end first.
    t.advance(LEASE_MS);
    await t.h.requestBookingConfirmation(yes(d), meta());
    const keys = holds(t).map((h) => h["idempotencyKey"]);
    expect(keys).toHaveLength(2);
    expect(keys[0]).not.toBe(keys[1]);
    expect(holds(t).every((h) => h["bookingId"] === d.draftId)).toBe(true);
    // The slot the booking holds is kept with it.
    expect(booking(t, d.draftId)).toMatchObject({
      status: "AWAITING_PAYMENT",
      slotId: t.control.slotId,
    });
  });
});

describe("the slot released, under the booking's lock (F8)", () => {
  it("the sweep's EXPIRED frees the slot, naming the booking", async () => {
    const t = setup();
    const d = await awaiting(t);
    t.advance(30 * MINUTE + 1);
    await t.h.runDue(SWEEP);
    expect(booking(t, d.draftId).status).toBe("EXPIRED");
    expect(releases(t)).toEqual([
      expect.objectContaining({ slotId: t.control.slotId, bookingId: d.draftId }),
    ]);
  });

  it("NOT_FOUND (the slot is no longer this booking's) is benign: it still expires", async () => {
    const t = setup();
    const d = await awaiting(t);
    t.control.releaseRefusal = "NOT_FOUND";
    t.advance(30 * MINUTE + 1);
    await t.h.runDue(SWEEP);
    expect(booking(t, d.draftId).status).toBe("EXPIRED");
  });

  it("vendor-service down: not expired yet, the next sweep tries again", async () => {
    const t = setup();
    const d = await awaiting(t);
    t.control.releaseRefusal = "UNAVAILABLE";
    t.advance(30 * MINUTE + 1);
    await t.h.runDue(SWEEP);
    expect(booking(t, d.draftId).status).toBe("AWAITING_PAYMENT");
    t.control.releaseRefusal = undefined;
    await t.h.runDue(SWEEP);
    expect(booking(t, d.draftId).status).toBe("EXPIRED");
  });

  it("a YES whose link can no longer be made (LINK_EXPIRED): EXPIRED and the slot freed", async () => {
    const t = setup();
    const d = await bookingDraft(t);
    t.control.linkRefusal = "LINK_EXPIRED";
    expect((await refusal(t.h.requestBookingConfirmation(yes(d), meta()))).code).toBe(
      "SUMMARY_CHANGED",
    );
    expect(booking(t, d.draftId).status).toBe("EXPIRED");
    expect(releases(t)).toEqual([
      expect.objectContaining({ slotId: t.control.slotId, bookingId: d.draftId }),
    ]);
  });
});

describe("the slot checked before BOOKED (PR #133 review F1, D-171 F2)", () => {
  it("still the booking's: BOOKED, after a fresh check under a new key", async () => {
    const t = setup();
    const d = await awaiting(t);
    await pay(t, d);
    expect(booking(t, d.draftId).status).toBe("BOOKED");
    expect(holds(t)).toHaveLength(2);
    expect(holds(t)[1]).toMatchObject({ bookingId: d.draftId });
    expect(holds(t)[1]?.["idempotencyKey"]).not.toBe(holds(t)[0]?.["idempotencyKey"]);
    expect(t.events("booking.confirmed")).toHaveLength(1);
  });

  for (const code of ["SLOT_TAKEN", "VALIDATION_FAILED", "VENDOR_CLOSED", "NOT_FOUND"]) {
    it(`no longer held (${code}): never BOOKED; cancelled, the whole payment back, the customer told`, async () => {
      const t = setup();
      const d = await awaiting(t);
      t.control.holdRefusal = code;
      await pay(t, d);
      expect(booking(t, d.draftId).status).toBe("CANCELLED");
      expect(t.events("booking.confirmed")).toHaveLength(0);
      expect(refunds(t)).toEqual([
        expect.objectContaining({
          refType: "booking",
          refId: d.draftId,
          amountCents: d.totals.totalCents,
          reasonKind: "auto_cancelled",
        }),
      ]);
      const cancelled = t.events("booking.cancelled");
      expect(cancelled.map((e) => e.data)).toEqual([
        expect.objectContaining({
          bookingId: d.draftId,
          by: "system",
          refundCents: d.totals.totalCents,
          late: false,
        }),
      ]);
      // Its hold.created after: given back once, not twice.
      await t.deliver(walletPaymentsEvents["hold.created"], {
        holdId: "00000000-0000-7000-8000-0000000000f8",
        userId: USER,
        refType: "booking",
        refId: d.draftId,
        amountCents: d.totals.totalCents,
      });
      expect(refunds(t)).toHaveLength(1);
    });
  }

  it("vendor-service down: nothing changes and the event is retried", async () => {
    const t = setup();
    const d = await awaiting(t);
    t.control.holdRefusal = "UNAVAILABLE";
    await expect(pay(t, d)).rejects.toBeDefined();
    expect(booking(t, d.draftId).status).toBe("AWAITING_PAYMENT");
    expect(refunds(t)).toHaveLength(0);
  });
});

describe("money for a booking that has ended is given back (design doc A)", () => {
  it("paid after the sweep expired it: one refund of what was paid, never BOOKED", async () => {
    const t = setup();
    const d = await awaiting(t);
    t.advance(30 * MINUTE + 1);
    await t.h.runDue(SWEEP);
    await pay(t, d);
    await t.deliver(walletPaymentsEvents["hold.created"], {
      holdId: "00000000-0000-7000-8000-0000000000f8",
      userId: USER,
      refType: "booking",
      refId: d.draftId,
      amountCents: d.totals.totalCents,
    });
    expect(booking(t, d.draftId).status).toBe("EXPIRED");
    expect(refunds(t)).toEqual([
      expect.objectContaining({
        refType: "booking",
        refId: d.draftId,
        amountCents: d.totals.totalCents,
        reasonKind: "customer_cancelled",
      }),
    ]);
  });

  it("money that is not the booking's (another amount) is only logged, never refunded from here", async () => {
    const t = setup();
    const d = await awaiting(t);
    await pay(t, d, d.totals.totalCents - 1);
    expect(refunds(t)).toHaveLength(0);
    expect(booking(t, d.draftId).status).toBe("AWAITING_PAYMENT");
  });
});

describe("cancel for bookings (§12; D-166 items 6, 16, 17, 19)", () => {
  const cancel = (t: T, d: DraftOut, by: string, confirm: boolean) =>
    t.h.cancel(
      { refId: d.draftId, by, reason: "plans changed", confirm, idempotencyKey: key("cancel") },
      meta(),
    );

  it("before payment: cancelled, nothing to give back, the held slot freed", async () => {
    const t = setup();
    const d = await awaiting(t);
    expect(await cancel(t, d, "user", true)).toEqual({
      cancelled: true,
      refundCents: 0,
      keptCents: 0,
    });
    expect(booking(t, d.draftId).status).toBe("CANCELLED");
    expect(releases(t)).toHaveLength(1);
  });

  it("24 hours or more before the slot: free, the whole payment back, the slot freed", async () => {
    const t = setup();
    const d = await booked(t);
    expect(await cancel(t, d, "user", false)).toEqual({
      cancelled: false,
      refundCents: d.totals.totalCents,
      keptCents: 0,
    });
    expect(booking(t, d.draftId).status).toBe("BOOKED");
    expect(await cancel(t, d, "user", true)).toEqual({
      cancelled: true,
      refundCents: d.totals.totalCents,
      keptCents: 0,
    });
    expect(booking(t, d.draftId).status).toBe("CANCELLED");
    expect(refunds(t)).toEqual([
      expect.objectContaining({
        amountCents: d.totals.totalCents,
        reasonKind: "customer_cancelled",
      }),
    ]);
    expect(releases(t)).toEqual([expect.objectContaining({ bookingId: d.draftId })]);
    expect(t.events("booking.cancelled").map((e) => e.data)).toEqual([
      expect.objectContaining({ by: "user", refundCents: d.totals.totalCents, late: false }),
    ]);
  });

  it("late (under 24 hours before a slot booked further ahead): shown, never done in chat", async () => {
    const t = setup();
    const d = await booked(t);
    t.advance(Date.parse(SLOT.startsAt) - t.now() - DAY + 1);
    expect(await cancel(t, d, "user", false)).toEqual({
      cancelled: false,
      refundCents: 0,
      keptCents: d.totals.totalCents,
    });
    expect((await refusal(cancel(t, d, "user", true))).code).toBe("INVALID_TRANSITION");
    expect(booking(t, d.draftId).status).toBe("BOOKED");
    expect(refunds(t)).toHaveLength(0);
  });

  it("a same-day booking (drafted under 24 hours ahead) is free until the pro sets off", async () => {
    const t = setup();
    t.advance(Date.parse(SLOT.startsAt) - t.now() - 3 * HOUR);
    const d = await booked(t);
    expect(await cancel(t, d, "user", true)).toMatchObject({
      cancelled: true,
      refundCents: d.totals.totalCents,
    });
  });

  it("staff (a pro no-show, D-166 item 19): the whole payment back, at any time", async () => {
    const t = setup();
    const d = await booked(t);
    t.advance(Date.parse(SLOT.startsAt) - t.now() + HOUR);
    expect(await cancel(t, d, "staff", true)).toMatchObject({
      cancelled: true,
      refundCents: d.totals.totalCents,
      keptCents: 0,
    });
    expect(booking(t, d.draftId).status).toBe("CANCELLED");
  });

  it("the vendor: VENDOR_CANCELLED, the whole payment back", async () => {
    const t = setup();
    const d = await booked(t);
    expect(await cancel(t, d, "vendor", true)).toMatchObject({ cancelled: true });
    expect(booking(t, d.draftId).status).toBe("VENDOR_CANCELLED");
    expect(refunds(t)).toEqual([expect.objectContaining({ reasonKind: "vendor_declined" })]);
  });

  it("an ended booking: INVALID_TRANSITION", async () => {
    const t = setup();
    const d = await booked(t);
    await cancel(t, d, "user", true);
    expect((await refusal(cancel(t, d, "staff", true))).code).toBe("INVALID_TRANSITION");
    expect(refunds(t)).toHaveLength(1);
  });
});

describe("D-165's hold deadline for bookings", () => {
  it("a booking holding an authorisation, 6 days after BOOKED: cancelled with everything back", async () => {
    const t = setup();
    const d = await booked(t);
    t.advance(HOLD_CANCEL_AFTER_MS - MINUTE);
    await t.h.runDue(SWEEP);
    expect(booking(t, d.draftId).status).toBe("BOOKED");
    t.advance(MINUTE);
    await t.h.runDue(SWEEP);
    expect(booking(t, d.draftId).status).toBe("CANCELLED");
    expect(refunds(t)).toEqual([
      expect.objectContaining({ amountCents: d.totals.totalCents, reasonKind: "auto_cancelled" }),
    ]);
    expect(releases(t)).toEqual([expect.objectContaining({ bookingId: d.draftId })]);
    expect(t.events("booking.cancelled").map((e) => e.data)).toEqual([
      expect.objectContaining({ by: "system", refundCents: d.totals.totalCents, late: false }),
    ]);
  });

  it("a booking charged at once (its slot more than 5 days out) is never ended by it", async () => {
    const t = setup();
    const far = {
      startsAt: new Date(t.now() + 10 * DAY).toISOString(),
      endsAt: new Date(t.now() + 10 * DAY + 2 * HOUR).toISOString(),
    };
    const d = await booked(t, far);
    t.advance(HOLD_CANCEL_AFTER_MS + HOUR);
    await t.h.runDue(SWEEP);
    expect(booking(t, d.draftId).status).toBe("BOOKED");
    expect(refunds(t)).toHaveLength(0);
  });
});

describe("erasure (§22)", () => {
  it("a closed booking's address, notes and photos go after the windows; then the erasure is answered", async () => {
    const t = setup();
    const d = await booked(t);
    await t.h.cancel(
      { refId: d.draftId, by: "user", reason: "x", confirm: true, idempotencyKey: key("c") },
      meta(),
    );
    await t.deliver(userServiceEvents["user.closed"], {
      userId: USER,
      mode: "delete",
      closedAt: new Date(t.now()).toISOString(),
      erasureDueAt: new Date(t.now() + 30 * DAY).toISOString(),
    });
    expect(booking(t, d.draftId).eraseAfter).toBeDefined();
    expect(t.events("privacy.erasure_completed")).toHaveLength(0);
    t.advance(ERASE_AFTER_DAYS * DAY + MINUTE);
    await t.h.runDue(SWEEP);
    expect(booking(t, d.draftId)).toMatchObject({ address: undefined, notes: undefined });
    expect(booking(t, d.draftId).photoKeys).toEqual([]);
    expect(t.events("privacy.erasure_completed")).toHaveLength(1);
  });

  it("an open booking is kept until it closes", async () => {
    const t = setup();
    const far = {
      startsAt: new Date(t.now() + 10 * DAY).toISOString(),
      endsAt: new Date(t.now() + 10 * DAY + 2 * HOUR).toISOString(),
    };
    const d = await booked(t, far);
    await t.deliver(userServiceEvents["user.closed"], {
      userId: USER,
      mode: "delete",
      closedAt: new Date(t.now()).toISOString(),
      erasureDueAt: new Date(t.now() + 30 * DAY).toISOString(),
    });
    t.advance(ERASE_AFTER_DAYS * DAY + MINUTE);
    await t.h.runDue(SWEEP);
    expect(booking(t, d.draftId).address).toBeDefined();
    expect(t.events("privacy.erasure_completed")).toHaveLength(0);
  });
});

describe("pin.verified acted on only for its own purpose (PR 3b review L4, D-169 item 11)", () => {
  for (const purpose of ["final_price", "late_cancel"] as const) {
    it(`an order's approval named ${purpose}, with the order's amount and hash: no hold`, async () => {
      const t = setup();
      const d = await draft(t);
      await t.h.requestConfirmation(
        { draftId: d.draftId, summaryHash: d.summaryHash, idempotencyKey: key("confirm") },
        meta(),
      );
      await t.deliver(authSecurityEvents["pin.verified"], {
        userId: USER,
        linkId: "00000000-0000-7000-8000-0000000000f9",
        approvalId: APPROVAL,
        refType: "order",
        refId: d.draftId,
        amountCents: d.totals.totalCents,
        summaryHash: d.summaryHash,
        savedCardId: "00000000-0000-7000-8000-0000000000c7",
        purpose,
      });
      expect(t.calls(t.fakes.wallet, "hold")).toHaveLength(0);
      expect(t.order(d.draftId).status).toBe("AWAITING_PAYMENT");
    });
  }

  it("pin_approve (and absent, an older producer) still holds", async () => {
    const t = setup();
    const d = await confirmed(t);
    expect(t.order(d.draftId).status).toBe("CONFIRMED");
  });
});
