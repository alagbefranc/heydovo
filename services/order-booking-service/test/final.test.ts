import { authSecurityEvents, walletPaymentsEvents } from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import { HOLD_CANCEL_AFTER_MS } from "../src/deadline";
import { FINAL_REMIND_BEFORE_MS } from "../src/final";
import { uuidv7 } from "../src/lib/ids";
import {
  APPROVAL,
  bookingDraft,
  key,
  meta,
  MINUTE,
  must,
  OTHER_USER,
  refusal,
  SLOT,
  setup,
  staff,
  USER,
  VENDOR,
} from "./helpers";
import type { DraftOut, T } from "./helpers";

/**
 * Order-booking C, money at the end (Task 3 item 7; D-166 items 2 to 6, 17 to 21; D-169 items 3,
 * 4, 8, 11, 12; D-172 item 7; D-174 items 1, 7, 10; D-184): the customer's late cancel on its PIN
 * page, the pro's final price and the customer's answer on the final-price page, the charge at the
 * end through the wallet, the one reminder and the end of every wait (24 hours or the hold
 * deadline). Bookings are paid by link only, so no final price ever needs the PIN.
 */
const SWEEP = "00000000-0000-7000-8000-000000000099";
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const SLOT_START = Date.parse(SLOT.startsAt);
const HOLD = "00000000-0000-7000-8000-0000000000f8";
const EXTRA_HOLD = "00000000-0000-7000-8000-0000000000f9";

const booking = (t: T, id: string) => must(t.memory.state.bookings.find((b) => b.id === id));
const history = (t: T, id: string) => t.memory.state.statusEvents.filter((e) => e.refId === id);
const captures = (t: T) => t.calls(t.fakes.wallet, "capture");
const refunds = (t: T) => t.calls(t.fakes.wallet, "refund");
const consumes = (t: T) => t.calls(t.fakes.auth, "consumeSecureLinks");
const logs = (t: T) => t.lines.map((l) => JSON.parse(l) as Record<string, unknown>);
const coded = (t: T, code: string) => logs(t).filter((l) => l["code"] === code);

async function booked(t: T): Promise<DraftOut> {
  const d = await bookingDraft(t);
  await t.h.requestBookingConfirmation(
    { draftId: d.draftId, summaryHash: d.summaryHash, idempotencyKey: key("yes") },
    meta(),
  );
  const paid = {
    userId: USER,
    refType: "booking",
    refId: d.draftId,
    amountCents: d.totals.totalCents,
  } as const;
  await t.deliver(walletPaymentsEvents["payment.succeeded"], { ...paid, method: "link" });
  await t.deliver(walletPaymentsEvents["hold.created"], { ...paid, holdId: HOLD });
  expect(booking(t, d.draftId).status).toBe("BOOKED");
  return d;
}

const pro = (t: T, d: DraftOut, status: string) =>
  t.h.updateBookingStatus(
    { ref: d.ref, status, actor: staff(), idempotencyKey: key(status) },
    meta(),
  );

async function started(t: T): Promise<DraftOut> {
  const d = await booked(t);
  t.advance(SLOT_START - 2 * HOUR - t.now());
  await pro(t, d, "ON_THE_WAY");
  t.advance(2 * HOUR);
  await pro(t, d, "STARTED");
  return d;
}

const quote = (t: T, d: DraftOut, finalAmountCents: number, extra: Record<string, unknown> = {}) =>
  t.h.submitFinalQuote(
    { ref: d.ref, finalAmountCents, actor: staff(), idempotencyKey: key("quote"), ...extra },
    meta(),
  );
const view = (t: T, d: DraftOut, userId = USER) =>
  t.h.getFinalQuote({ refId: d.draftId, userId }, meta()) as Promise<{
    summaryHash: string;
    extraCents: number;
    revision: number;
    state: string;
    totals: { totalCents: number; taxCents: number };
  }>;
const answer = async (t: T, d: DraftOut, a: "approve" | "decline", hash?: string) =>
  t.h.answerFinalQuote(
    {
      refId: d.draftId,
      userId: USER,
      summaryHash: hash ?? (await view(t, d)).summaryHash,
      answer: a,
      idempotencyKey: key("answer"),
    },
    meta(),
  );
const link = (t: T, d: DraftOut, userId = USER) =>
  t.h.getFinalQuoteLink({ refId: d.draftId, userId, idempotencyKey: key("link") }, meta());

/** The call-out's capture lines (99.00 + 12% tax, the 2.50 fee + 12%: 113.68; 8% of 99.00). */
const calloutCapture = (d: DraftOut) => ({
  holdId: HOLD,
  idempotencyKey: `${d.draftId}:capture`,
  splits: {
    vendorId: VENDOR,
    itemsSubtotalCents: 9_900,
    vendorCollectedTaxCents: 1_188,
    platformRemittedItemsTaxCents: 0,
    commissionBps: 800,
    commissionCents: 792,
    serviceFeeCents: 250,
    feesTaxCents: 30,
    deliveryFeeShownCents: 0,
  },
});

describe("the late cancel on its PIN page (D-166 items 6, 17; D-169 item 8)", () => {
  const late = async (t: T) => {
    const d = await booked(t);
    t.advance(SLOT_START - DAY + 1 - t.now());
    return d;
  };
  const cancelIt = (t: T, d: DraftOut, idempotencyKey = key("cancel")) =>
    t.h.cancelAs(["user"])(
      { refId: d.draftId, by: "user", reason: "changed plans", confirm: true, idempotencyKey },
      meta(),
    );
  const pinLate = (t: T, d: DraftOut, over: Record<string, unknown> = {}) =>
    t.deliver(authSecurityEvents["pin.verified"], {
      userId: USER,
      linkId: uuidv7(t.now()),
      approvalId: APPROVAL,
      refType: "booking",
      refId: d.draftId,
      amountCents: d.totals.totalCents,
      summaryHash: d.summaryHash,
      purpose: "late_cancel",
      ...over,
    });

  it("confirmed in chat: not cancelled; the late_cancel link bound to the booking, the amount kept and its summary", async () => {
    const t = setup();
    const d = await late(t);
    expect(await cancelIt(t, d)).toEqual({
      cancelled: false,
      refundCents: 0,
      keptCents: d.totals.totalCents,
      cancelUrl: "https://pay.example.test/p/xyz",
    });
    expect(t.calls(t.fakes.auth, "createSecureLink").at(-1)).toMatchObject({
      purpose: "late_cancel",
      userId: USER,
      refType: "booking",
      refId: d.draftId,
      amountCents: d.totals.totalCents,
      summaryHash: d.summaryHash,
    });
    expect(booking(t, d.draftId).status).toBe("BOOKED");
    expect(t.events("booking.cancelled")).toEqual([]);
    expect(captures(t)).toEqual([]);
  });

  it("the link is never kept under the key (D-164): a repeat mints it again, the key's own hash", async () => {
    const t = setup();
    const d = await late(t);
    const k = key("cancel");
    await cancelIt(t, d, k);
    await cancelIt(t, d, k);
    const mints = t
      .calls(t.fakes.auth, "createSecureLink")
      .filter((c) => c["purpose"] === "late_cancel");
    expect(mints).toHaveLength(2);
    expect(mints[0]?.["idempotencyKey"]).toBe(mints[1]?.["idempotencyKey"]);
    expect(String(mints[0]?.["idempotencyKey"])).not.toContain(k);
    expect(JSON.stringify(t.memory.state)).not.toContain("pay.example.test/p/xyz");
  });

  it("the page's PIN (pin.verified late_cancel): CANCELLED_LATE, the whole total charged (the pro the call-out less commission), the slot freed, once", async () => {
    const t = setup();
    const d = await late(t);
    const { envelope } = await pinLate(t, d);
    expect(booking(t, d.draftId).status).toBe("CANCELLED_LATE");
    expect(history(t, d.draftId).at(-1)).toMatchObject({
      from: "BOOKED",
      to: "CANCELLED_LATE",
      actorKind: "user",
    });
    expect(captures(t)).toEqual([calloutCapture(d)]);
    expect(refunds(t)).toEqual([]);
    expect(t.events("booking.cancelled").map((e) => e.data)).toEqual([
      {
        bookingId: d.draftId,
        ref: d.ref,
        by: "user",
        reason: "late cancel",
        refundCents: 0,
        late: true,
      },
    ]);
    expect(t.calls(t.fakes.vendors, "releaseSlot")).toHaveLength(1);
    // Redelivered, and a second PIN on another link: nothing more.
    await t.deliver(authSecurityEvents["pin.verified"], {} as never, envelope);
    await pinLate(t, d);
    expect(captures(t)).toHaveLength(1);
    expect(t.events("booking.cancelled")).toHaveLength(1);
  });

  it("from ON_THE_WAY too: CANCELLED_LATE", async () => {
    const t = setup();
    const d = await booked(t);
    t.advance(SLOT_START - 2 * HOUR - t.now());
    await pro(t, d, "ON_THE_WAY");
    await pinLate(t, d);
    expect(booking(t, d.draftId).status).toBe("CANCELLED_LATE");
  });

  it.each([
    ["another amount", { amountCents: 100 }],
    ["another summary", { summaryHash: "f".repeat(64) }],
    ["another user", { userId: OTHER_USER }],
  ])("%s: nothing happens", async (_name, over) => {
    const t = setup();
    const d = await late(t);
    await pinLate(t, d, over);
    expect(booking(t, d.draftId).status).toBe("BOOKED");
    expect(captures(t)).toEqual([]);
  });

  it("the pro started meanwhile, or the cancel became free (24 hours or more ahead): nothing happens", async () => {
    const t = setup();
    const d = await booked(t);
    await pinLate(t, d);
    expect(booking(t, d.draftId).status).toBe("BOOKED");
    t.advance(SLOT_START - 2 * HOUR - t.now());
    await pro(t, d, "ON_THE_WAY");
    t.advance(2 * HOUR);
    await pro(t, d, "STARTED");
    await pinLate(t, d);
    expect(booking(t, d.draftId).status).toBe("STARTED");
    expect(captures(t)).toEqual([]);
  });

  it("an order's pin_approve never cancels a booking, and a booking's late_cancel never places an order's hold", async () => {
    const t = setup();
    const d = await late(t);
    await pinLate(t, d, { purpose: "pin_approve" });
    await pinLate(t, d, { purpose: undefined });
    expect(booking(t, d.draftId).status).toBe("BOOKED");
    expect(t.calls(t.fakes.wallet, "hold")).toEqual([]);
  });
});

describe("the final price (D-166 items 2, 3, 21; D-169 item 3)", () => {
  it("from STARTED: FINAL_QUOTE_PENDING, booking.final_quote_sent, the price priced as the whole job, its wait 24 hours", async () => {
    const t = setup();
    const d = await started(t);
    expect(await quote(t, d, 15_000, { notes: "Replaced the trap and two valves" })).toEqual({
      ref: d.ref,
      status: "FINAL_QUOTE_PENDING",
    });
    expect(history(t, d.draftId).at(-1)).toMatchObject({
      from: "STARTED",
      to: "FINAL_QUOTE_PENDING",
      actorKind: "vendor",
      via: "portal",
    });
    expect(t.events("booking.final_quote_sent").map((e) => e.data)).toEqual([
      { bookingId: d.draftId, ref: d.ref, finalAmountCents: 15_000 },
    ]);
    // 150.00 + 12% = 168.00, the 2.50 fee + 12% = 2.80: 170.80; 113.68 approved: 57.12 more.
    const v = await view(t, d);
    expect(v).toMatchObject({
      ref: d.ref,
      vendorName: "Mama's Kitchen",
      serviceName: "Leak repair",
      work: "Replaced the trap and two valves",
      totals: {
        itemsSubtotalCents: 15_000,
        itemsTaxCents: 1_800,
        feesTaxCents: 30,
        taxCents: 1_830,
        deliveryFeeCents: 0,
        serviceFeeCents: 250,
        totalCents: 17_080,
      },
      approvedCents: 11_368,
      extraCents: 5_712,
      needsPin: false,
      revision: 1,
      state: "pending",
    });
    expect(v.summaryHash).toMatch(/^[0-9a-f]{64}$/);
    expect(booking(t, d.draftId).finalQuote?.expiresAt.getTime()).toBe(t.now() + DAY);
  });

  it("below the call-out: VALIDATION_FAILED; not started: INVALID_TRANSITION; another trade: NOT_FOUND; the flag off: NOT_FOUND", async () => {
    const t = setup();
    const d = await booked(t);
    expect((await refusal(quote(t, d, 15_000))).code).toBe("INVALID_TRANSITION");
    t.advance(SLOT_START - 2 * HOUR - t.now());
    await pro(t, d, "ON_THE_WAY");
    await pro(t, d, "STARTED");
    expect((await refusal(quote(t, d, 9_899))).code).toBe("VALIDATION_FAILED");
    const other = { ...staff(), vendorId: "00000000-0000-7000-8000-0000000000b9" };
    expect((await refusal(quote(t, d, 15_000, { actor: other }))).code).toBe("NOT_FOUND");
    t.deps.bookingsLifecycle = false;
    expect((await refusal(quote(t, d, 15_000))).code).toBe("NOT_FOUND");
    expect(booking(t, d.draftId).status).toBe("STARTED");
    expect(t.events("booking.final_quote_sent")).toEqual([]);
  });

  it("an extra under Stripe's 50 cents (D-174 item 7): VALIDATION_FAILED; exactly the call-out, or 50 cents more, is accepted", async () => {
    const t = setup();
    const d = await started(t);
    // 99.40 + 12% = 111.33: 45 cents more than approved.
    expect((await refusal(quote(t, d, 9_940))).code).toBe("VALIDATION_FAILED");
    await quote(t, d, 9_900);
    expect((await view(t, d)).extraCents).toBe(0);
  });

  it("getFinalQuote: NOT_FOUND for another user, or before any price", async () => {
    const t = setup();
    const d = await started(t);
    expect((await refusal(view(t, d))).code).toBe("NOT_FOUND");
    await quote(t, d, 15_000);
    expect((await refusal(view(t, d, OTHER_USER))).code).toBe("NOT_FOUND");
  });

  it("the link to text (D-184): the final_price page for this revision, bound to its summary, with no amount (a link payer takes no PIN)", async () => {
    const t = setup();
    const d = await started(t);
    expect((await refusal(link(t, d))).code).toBe("NOT_FOUND");
    await quote(t, d, 15_000);
    expect(await link(t, d)).toMatchObject({
      url: "https://pay.example.test/p/xyz",
      purpose: "final_price",
    });
    const minted = t.calls(t.fakes.auth, "createSecureLink").at(-1);
    expect(minted).toEqual({
      purpose: "final_price",
      userId: USER,
      refType: "booking",
      refId: d.draftId,
      summaryHash: (await view(t, d)).summaryHash,
      idempotencyKey: expect.stringMatching(/^final_price:[0-9a-f]{64}$/) as unknown,
    });
    expect((await refusal(link(t, d, OTHER_USER))).code).toBe("NOT_FOUND");
  });
});

describe("the customer's answer and the charge (D-166 items 2 to 5, 18, 21; D-174 items 1, 10)", () => {
  it("approved at the call-out's price: DONE, the call-out captured, the link used up, then COMPLETED", async () => {
    const t = setup();
    const d = await started(t);
    await quote(t, d, 9_900);
    expect(await answer(t, d, "approve")).toEqual({ ref: d.ref, status: "DONE", next: "none" });
    expect(captures(t)).toEqual([calloutCapture(d)]);
    expect(consumes(t)).toEqual([
      {
        userId: USER,
        purpose: "final_price",
        refType: "booking",
        refId: d.draftId,
        idempotencyKey: `consume:${d.draftId}:1`,
      },
    ]);
    expect(booking(t, d.draftId).status).toBe("COMPLETED");
    expect(
      history(t, d.draftId)
        .map((e) => e.to)
        .slice(-3),
    ).toEqual(["FINAL_APPROVED", "DONE", "COMPLETED"]);
    expect(t.events("booking.final_quote_answered").map((e) => e.data)).toEqual([
      { bookingId: d.draftId, ref: d.ref, answer: "approve", revision: 1, extraCents: 0 },
    ]);
    expect(t.events("booking.completed").map((e) => e.data)).toEqual([
      { bookingId: d.draftId, ref: d.ref },
    ]);
  });

  it("approved higher (a link payer): FINAL_APPROVED, the difference's link to text, then paid: both parts captured in turn, the commission on the final total", async () => {
    const t = setup();
    const d = await started(t);
    await quote(t, d, 15_000);
    const hash = (await view(t, d)).summaryHash;
    expect(await answer(t, d, "approve")).toEqual({
      ref: d.ref,
      status: "FINAL_APPROVED",
      next: "pay_link_texted",
    });
    expect(t.events("booking.final_quote_answered").map((e) => e.data["extraCents"])).toEqual([
      5_712,
    ]);
    expect(captures(t)).toEqual([]);
    expect(await link(t, d)).toMatchObject({
      purpose: "pay_link",
      url: "https://pay.example.test/l/abc",
    });
    expect(t.calls(t.fakes.wallet, "createPaymentLink").at(-1)).toEqual({
      userId: USER,
      refType: "booking",
      refId: d.draftId,
      amountCents: 5_712,
      part: "final_extra",
      summaryHash: hash,
      slotEndsAt: SLOT.endsAt,
      idempotencyKey: expect.stringMatching(
        new RegExp(`^${d.draftId}:final-link:1:[0-9a-f]{64}$`),
      ) as unknown,
    });
    // The difference paid: the wallet's two events.
    await t.deliver(walletPaymentsEvents["payment.succeeded"], {
      userId: USER,
      refType: "booking",
      refId: d.draftId,
      amountCents: 5_712,
      method: "link",
    });
    expect(booking(t, d.draftId).status).toBe("FINAL_APPROVED");
    await t.deliver(walletPaymentsEvents["hold.created"], {
      holdId: EXTRA_HOLD,
      userId: USER,
      refType: "booking",
      refId: d.draftId,
      amountCents: 5_712,
    });
    expect(captures(t)).toEqual([
      calloutCapture(d),
      {
        holdId: EXTRA_HOLD,
        idempotencyKey: `${d.draftId}:capture-extra`,
        splits: {
          vendorId: VENDOR,
          itemsSubtotalCents: 5_100,
          vendorCollectedTaxCents: 612,
          platformRemittedItemsTaxCents: 0,
          commissionBps: 800,
          // 8% of 150.00 (12.00) less the call-out's 7.92.
          commissionCents: 408,
          serviceFeeCents: 0,
          feesTaxCents: 0,
          deliveryFeeShownCents: 0,
        },
      },
    ]);
    expect(booking(t, d.draftId).status).toBe("COMPLETED");
    expect(t.events("booking.unmatched")).toEqual([]);
    expect(logs(t).filter((l) => l["msg"] === "unmatched payment")).toEqual([]);
    expect((await refusal(link(t, d))).code).toBe("NOT_FOUND");
  });

  it("a newer price than the page showed: SUMMARY_CHANGED; answered once: a second answer is INVALID_TRANSITION; a retry of the same key answers the same", async () => {
    const t = setup();
    const d = await started(t);
    await quote(t, d, 9_900);
    expect((await refusal(answer(t, d, "approve", "e".repeat(64)))).code).toBe("SUMMARY_CHANGED");
    const input = {
      refId: d.draftId,
      userId: USER,
      summaryHash: (await view(t, d)).summaryHash,
      answer: "approve",
      idempotencyKey: key("answer"),
    };
    const first = await t.h.answerFinalQuote(input, meta());
    expect(await t.h.answerFinalQuote(input, meta())).toEqual(first);
    expect((await refusal(answer(t, d, "decline"))).code).toBe("INVALID_TRANSITION");
    expect(captures(t)).toHaveLength(1);
  });

  it("another user, or the flag off: NOT_FOUND", async () => {
    const t = setup();
    const d = await started(t);
    await quote(t, d, 9_900);
    const hash = (await view(t, d)).summaryHash;
    const input = {
      refId: d.draftId,
      userId: OTHER_USER,
      summaryHash: hash,
      answer: "approve",
      idempotencyKey: key(),
    };
    expect((await refusal(t.h.answerFinalQuote(input, meta()))).code).toBe("NOT_FOUND");
    t.deps.bookingsLifecycle = false;
    expect((await refusal(answer(t, d, "approve", hash))).code).toBe("NOT_FOUND");
    expect(booking(t, d.draftId).status).toBe("FINAL_QUOTE_PENDING");
  });

  it("declined: back to STARTED, the pro told, the link used up; one revised price (revision 2), declined too: the call-out alone charged, staff alerted; a third price INVALID_TRANSITION", async () => {
    const t = setup();
    const d = await started(t);
    await quote(t, d, 15_000);
    expect(await answer(t, d, "decline")).toEqual({ ref: d.ref, status: "STARTED", next: "none" });
    expect((await view(t, d)).state).toBe("declined");
    expect(consumes(t).map((c) => c["idempotencyKey"])).toEqual([`consume:${d.draftId}:1`]);
    await quote(t, d, 12_000);
    expect(await view(t, d)).toMatchObject({ revision: 2, state: "pending" });
    expect(t.events("booking.final_quote_sent")).toHaveLength(2);
    expect(await answer(t, d, "decline")).toEqual({ ref: d.ref, status: "DONE", next: "none" });
    expect(booking(t, d.draftId).status).toBe("COMPLETED");
    expect(captures(t)).toEqual([calloutCapture(d)]);
    expect(consumes(t).map((c) => c["idempotencyKey"])).toEqual([
      `consume:${d.draftId}:1`,
      `consume:${d.draftId}:2`,
    ]);
    expect(coded(t, "final_price_unsettled")).toEqual([
      expect.objectContaining({ level: "error", bookingId: d.draftId }),
    ]);
    expect(
      t.events("booking.final_quote_answered").map((e) => [e.data["answer"], e.data["revision"]]),
    ).toEqual([
      ["decline", 1],
      ["decline", 2],
    ]);
    expect((await refusal(quote(t, d, 13_000))).code).toBe("INVALID_TRANSITION");
  });

  it("a revision while the first price's links are not yet used up (PR #135 review M1): UNAVAILABLE, then accepted once they are", async () => {
    const t = setup();
    const d = await started(t);
    await quote(t, d, 15_000);
    t.control.consumeFails = true;
    await answer(t, d, "decline");
    expect((await refusal(quote(t, d, 12_000))).code).toBe("UNAVAILABLE");
    expect(booking(t, d.draftId).status).toBe("STARTED");
    t.control.consumeFails = false;
    await quote(t, d, 12_000);
    expect((await view(t, d)).revision).toBe(2);
  });

  it("a capture refused for good (D-174 item 8): never COMPLETED, ops told", async () => {
    const t = setup();
    const d = await started(t);
    await quote(t, d, 9_900);
    t.control.captureRefusal = "CONFLICT";
    await answer(t, d, "approve");
    expect(booking(t, d.draftId).status).toBe("DONE");
    expect(t.events("booking.completed")).toEqual([]);
    expect(coded(t, "booking_capture_refused")).toEqual([
      expect.objectContaining({ level: "error", bookingId: d.draftId }),
    ]);
    await t.h.runDue(SWEEP);
    expect(booking(t, d.draftId).status).toBe("DONE");
  });

  it("the call-out's capture refused: the difference is never captured alone (review L1)", async () => {
    const t = setup();
    const d = await started(t);
    await quote(t, d, 15_000);
    await answer(t, d, "approve");
    t.control.captureRefusal = "CONFLICT";
    await t.deliver(walletPaymentsEvents["hold.created"], {
      holdId: EXTRA_HOLD,
      userId: USER,
      refType: "booking",
      refId: d.draftId,
      amountCents: 5_712,
    });
    // Asked once more under the same key before the refusal is believed (D-239), never after.
    const asked = [`${d.draftId}:capture`, `${d.draftId}:capture`];
    expect(captures(t).map((c) => c["idempotencyKey"])).toEqual(asked);
    const steps = () => booking(t, d.draftId).settlements.filter((s) => s.kind === "capture");
    expect(steps().every((s) => s.refused === true)).toBe(true);
    expect(booking(t, d.draftId).status).toBe("DONE");
    // Staff told of both, in one record; the booking stays theirs to finish.
    await t.h.runDue(SWEEP);
    await t.h.runDue(SWEEP);
    expect(steps().map((s) => [s.done, s.refused])).toEqual([
      [true, true],
      [true, true],
    ]);
    expect(t.alerts.map((a) => a.record)).toMatchObject([
      {
        kind: "settlement_refused",
        count: 2,
        refType: "booking",
        refId: d.draftId,
        step: "capture",
      },
    ]);
    expect(captures(t).map((c) => c["idempotencyKey"])).toEqual(asked);
    expect(booking(t, d.draftId).status).toBe("DONE");
  });

  it("charged but the move to COMPLETED lost (a crash between): the sweep completes it once (review M1a)", async () => {
    const t = setup();
    const d = await started(t);
    await quote(t, d, 9_900);
    await answer(t, d, "approve");
    // Put back to DONE as a crash before the move's commit leaves it (the in-memory outbox keeps
    // the first event, which a crash would have rolled back with the move).
    booking(t, d.draftId).status = "DONE";
    await t.h.runDue(SWEEP);
    await t.h.runDue(SWEEP);
    expect(booking(t, d.draftId).status).toBe("COMPLETED");
    expect(t.events("booking.completed")).toHaveLength(2);
    expect(captures(t)).toHaveLength(1);
  });

  it("a capture taken by the other caller meanwhile and then refused here (CONFLICT): the step stays done, not refused, and the booking completes (review M1b)", async () => {
    const t = setup();
    const d = await started(t);
    await quote(t, d, 9_900);
    t.control.onCapture = () => {
      // The other caller (the sweep) captured under the same key and marked it done first.
      const step = booking(t, d.draftId).settlements.find((s) => s.kind === "capture");
      if (step !== undefined) step.done = true;
    };
    t.control.captureRefusal = "CONFLICT";
    await answer(t, d, "approve");
    const step = must(booking(t, d.draftId).settlements.find((s) => s.kind === "capture"));
    expect(step.refused).toBeUndefined();
    expect(booking(t, d.draftId).status).toBe("COMPLETED");
  });

  it("the other caller took the charge and stopped before saving it (CONFLICT, then its own answer under the same key): never refused, and the booking completes (D-239)", async () => {
    const t = setup();
    const d = await started(t);
    await quote(t, d, 9_900);
    t.fakes.wallet.failNext("capture", { code: "CONFLICT" });
    await answer(t, d, "approve");
    const step = must(booking(t, d.draftId).settlements.find((s) => s.kind === "capture"));
    expect(step).toMatchObject({ done: true });
    expect(step.refused).toBeUndefined();
    expect(booking(t, d.draftId).status).toBe("COMPLETED");
    expect(new Set(captures(t).map((c) => c["idempotencyKey"]))).toEqual(
      new Set([`${d.draftId}:capture`]),
    );
    expect(coded(t, "booking_capture_refused")).toEqual([]);
    expect(logs(t).filter((l) => l["message"] === "settlement refused")).toEqual([]);
    await t.h.runDue(SWEEP);
    expect(t.alerts).toEqual([]);
  });

  it("no answer from the wallet is not a refusal: asked for once in the call, then by the sweep under the same key (D-239)", async () => {
    const t = setup();
    const d = await started(t);
    await quote(t, d, 9_900);
    t.control.captureRefusal = "UNAVAILABLE";
    await answer(t, d, "approve");
    // One ask is two sends: the client itself sends once more (`same-key-once`).
    expect(captures(t)).toHaveLength(2);
    await t.h.runDue(SWEEP);
    expect(captures(t)).toHaveLength(4);
    t.control.captureRefusal = undefined;
    await t.h.runDue(SWEEP);
    expect(new Set(captures(t).map((c) => c["idempotencyKey"])).size).toBe(1);
    expect(booking(t, d.draftId).status).toBe("COMPLETED");
  });

  it("the other caller took the call-out's charge first: the difference is still charged, once (D-239)", async () => {
    const t = setup();
    const d = await started(t);
    await quote(t, d, 15_000);
    await answer(t, d, "approve");
    t.fakes.wallet.failNext("capture", { code: "CONFLICT" });
    await t.deliver(walletPaymentsEvents["hold.created"], {
      holdId: EXTRA_HOLD,
      userId: USER,
      refType: "booking",
      refId: d.draftId,
      amountCents: 5_712,
    });
    expect(captures(t).filter((c) => c["holdId"] === EXTRA_HOLD)).toHaveLength(1);
    expect(booking(t, d.draftId).status).toBe("COMPLETED");
    await t.h.runDue(SWEEP);
    expect(t.alerts).toEqual([]);
  });
});

describe("the waits: one reminder, then the end (D-166 items 5, 19, 21; D-165)", () => {
  it("unanswered: one reminder 12 hours before the wait ends, then at 24 hours the call-out alone charged, the link used up, staff alerted", async () => {
    const t = setup();
    const d = await started(t);
    await quote(t, d, 15_000);
    t.advance(DAY - FINAL_REMIND_BEFORE_MS - 1);
    await t.h.runDue(SWEEP);
    expect(t.events("booking.final_quote_sent")).toHaveLength(1);
    t.advance(1);
    await t.h.runDue(SWEEP);
    await t.h.runDue(SWEEP);
    expect(t.events("booking.final_quote_sent").map((e) => e.data)).toEqual([
      { bookingId: d.draftId, ref: d.ref, finalAmountCents: 15_000 },
      { bookingId: d.draftId, ref: d.ref, finalAmountCents: 15_000 },
    ]);
    t.advance(FINAL_REMIND_BEFORE_MS - 1);
    await t.h.runDue(SWEEP);
    expect(booking(t, d.draftId).status).toBe("FINAL_QUOTE_PENDING");
    t.advance(1);
    expect((await refusal(answer(t, d, "approve"))).code).toBe("INVALID_TRANSITION");
    await t.h.runDue(SWEEP);
    expect(booking(t, d.draftId).status).toBe("COMPLETED");
    expect(captures(t)).toEqual([calloutCapture(d)]);
    expect(consumes(t).map((c) => c["idempotencyKey"])).toEqual([`consume:${d.draftId}:1`]);
    expect(coded(t, "final_price_unsettled")).toHaveLength(1);
  });

  it("declined and no revision within 24 hours: the call-out alone charged", async () => {
    const t = setup();
    const d = await started(t);
    await quote(t, d, 15_000);
    await answer(t, d, "decline");
    t.advance(DAY - 1);
    await t.h.runDue(SWEEP);
    expect(booking(t, d.draftId).status).toBe("STARTED");
    t.advance(1);
    await t.h.runDue(SWEEP);
    expect(booking(t, d.draftId).status).toBe("COMPLETED");
    expect(captures(t)).toEqual([calloutCapture(d)]);
  });

  it("approved higher and the difference never paid: at the wait's end the call-out alone; a late payment of the difference (approved and paid) is captured, never stuck, and ops told (review H2)", async () => {
    const t = setup();
    const d = await started(t);
    await quote(t, d, 15_000);
    await answer(t, d, "approve");
    t.advance(DAY);
    await t.h.runDue(SWEEP);
    expect(booking(t, d.draftId).status).toBe("COMPLETED");
    expect(captures(t)).toEqual([calloutCapture(d)]);
    const late = () =>
      t.deliver(walletPaymentsEvents["hold.created"], {
        holdId: EXTRA_HOLD,
        userId: USER,
        refType: "booking",
        refId: d.draftId,
        amountCents: 5_712,
      });
    await late();
    await late();
    // The customer approved this price and paid it (a checkout link is charged at once): the
    // difference is captured as approved, never refunded from the call-out's charge.
    expect(refunds(t)).toEqual([]);
    expect(captures(t).map((c) => [c["idempotencyKey"], c["holdId"]])).toEqual([
      [`${d.draftId}:capture`, HOLD],
      [`${d.draftId}:capture-extra`, EXTRA_HOLD],
    ]);
    expect(booking(t, d.draftId).status).toBe("COMPLETED");
    expect(coded(t, "final_extra_paid_late")).toEqual([
      expect.objectContaining({ level: "error", bookingId: d.draftId }),
    ]);
  });

  it("the difference's link (review H1, H2): a new link for each new key (an expired one is never terminal), none with under 35 minutes left, and an approval with under an hour left waits an hour for the payment", async () => {
    const t = setup();
    const d = await started(t);
    await quote(t, d, 15_000);
    t.advance(DAY - 10 * MINUTE);
    await answer(t, d, "approve");
    const approvedAt = t.now();
    expect(booking(t, d.draftId).finalQuote?.expiresAt.getTime()).toBe(approvedAt + HOUR);
    const keyOf = async (k: string) => {
      await t.h.getFinalQuoteLink({ refId: d.draftId, userId: USER, idempotencyKey: k }, meta());
      return t.calls(t.fakes.wallet, "createPaymentLink").at(-1)?.["idempotencyKey"];
    };
    const [k1, k2] = [key("l"), key("l")];
    const first = await keyOf(k1);
    expect(await keyOf(k1)).toBe(first);
    expect(await keyOf(k2)).not.toBe(first);
    t.advance(HOUR - 35 * MINUTE);
    await keyOf(key("l"));
    t.advance(1);
    expect((await refusal(link(t, d))).code).toBe("NOT_FOUND");
  });

  it("a booking charged at once (its slot over 5 days out: no hold deadline), started and never priced: the call-out alone a day after the slot ends (review M2)", async () => {
    const t = setup();
    const d = await started(t);
    const b = booking(t, d.draftId);
    const linkAt = must(history(t, d.draftId).find((e) => e.to === "AWAITING_PAYMENT")).at;
    b.slotEnd = new Date(linkAt.getTime() + 6 * DAY);
    t.advance(b.slotEnd.getTime() + DAY - 1 - t.now());
    await t.h.runDue(SWEEP);
    expect(booking(t, d.draftId).status).toBe("STARTED");
    t.advance(1);
    await t.h.runDue(SWEEP);
    expect(booking(t, d.draftId).status).toBe("COMPLETED");
    expect(captures(t)).toEqual([calloutCapture(d)]);
    expect(coded(t, "final_price_unsettled")).toHaveLength(1);
  });

  it("the hold deadline comes first: the wait ends with it, and a started booking with no price is charged the call-out then", async () => {
    const t = setup();
    const d = await started(t);
    const bookedAt = must(history(t, d.draftId).find((e) => e.to === "BOOKED")).at.getTime();
    const deadline = bookedAt + HOLD_CANCEL_AFTER_MS;
    t.advance(deadline - HOUR - t.now());
    await quote(t, d, 15_000);
    expect(booking(t, d.draftId).finalQuote?.expiresAt.getTime()).toBe(deadline);

    const t2 = setup();
    const d2 = await started(t2);
    t2.advance(deadline - 1 - t2.now());
    await t2.h.runDue(SWEEP);
    expect(booking(t2, d2.draftId).status).toBe("STARTED");
    t2.advance(1);
    await t2.h.runDue(SWEEP);
    expect(booking(t2, d2.draftId).status).toBe("COMPLETED");
    expect(captures(t2)).toEqual([calloutCapture(d2)]);
    expect(coded(t2, "final_price_unsettled")).toHaveLength(1);
  });
});

describe("races: approve, cancel and the wait's end on one booking (§17)", () => {
  it("approve and decline at once under two keys: exactly one wins, the other INVALID_TRANSITION", async () => {
    const t = setup();
    const d = await started(t);
    await quote(t, d, 9_900);
    const hash = (await view(t, d)).summaryHash;
    const results = await Promise.allSettled([
      answer(t, d, "approve", hash),
      answer(t, d, "decline", hash),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(t.events("booking.final_quote_answered")).toHaveLength(1);
    expect(captures(t).length).toBeLessThanOrEqual(1);
  });

  it("staff's cancel of a started booking is refused: an approved price is never undone by a cancel", async () => {
    const t = setup();
    const d = await started(t);
    await quote(t, d, 9_900);
    const staffCancel = t.h.cancelAs(["staff"])(
      { refId: d.draftId, by: "staff", reason: "x", confirm: true, idempotencyKey: key() },
      meta(),
    );
    expect((await refusal(staffCancel)).code).toBe("INVALID_TRANSITION");
    await answer(t, d, "approve");
    expect(booking(t, d.draftId).status).toBe("COMPLETED");
    expect(refunds(t)).toEqual([]);
  });
});

describe("no cancel once the work started (D-185): only a dispute", () => {
  const cancelBy = (t: T, d: DraftOut, by: string, confirm: boolean) =>
    (by === "system" ? t.h.cancel : t.h.cancelAs([by]))(
      { refId: d.draftId, by, reason: "x", confirm, idempotencyKey: key(`cancel-${by}`) },
      meta(),
    );

  it.each(["STARTED", "FINAL_QUOTE_PENDING", "FINAL_APPROVED", "DONE", "COMPLETED"])(
    "%s: the customer's, staff's, the system's and the pro's cancel and the late-cancel PIN change nothing",
    async (status) => {
      const t = setup();
      const d = await started(t);
      booking(t, d.draftId).status = status;
      const before = history(t, d.draftId).length;
      for (const by of ["user", "staff", "system"]) {
        for (const confirm of [false, true]) {
          // The state now, so the caller can point the customer to a dispute.
          expect(await refusal(cancelBy(t, d, by, confirm))).toMatchObject({
            code: "INVALID_TRANSITION",
            details: { current: status, ref: d.ref },
          });
        }
      }
      expect((await refusal(pro(t, d, "VENDOR_CANCELLED"))).code).toBe("INVALID_TRANSITION");
      await t.deliver(authSecurityEvents["pin.verified"], {
        userId: USER,
        linkId: uuidv7(t.now()),
        approvalId: APPROVAL,
        refType: "booking",
        refId: d.draftId,
        amountCents: d.totals.totalCents,
        summaryHash: d.summaryHash,
        purpose: "late_cancel",
      });
      expect(booking(t, d.draftId).status).toBe(status);
      expect(history(t, d.draftId)).toHaveLength(before);
      expect(captures(t)).toEqual([]);
      expect(refunds(t)).toEqual([]);
      expect(t.events("booking.cancelled")).toEqual([]);
    },
  );
});

describe("a booking's status and track link for the secure pages (D-186 review H1, H2; D-187)", () => {
  const status = (t: T, d: DraftOut, userId = USER) =>
    t.h.getStatus({ refId: d.draftId, userId }, meta()) as Promise<Record<string, unknown>>;
  const track = (t: T, d: DraftOut, userId = USER, idempotencyKey = key("track")) =>
    t.h.getTrackLink({ refId: d.draftId, userId, idempotencyKey }, meta());

  it("getStatus sends the booking view: the service, the slot, when the pro set off, then the final price", async () => {
    const t = setup();
    const d = await booked(t);
    expect((await status(t, d))["booking"]).toEqual({
      serviceName: "Leak repair",
      slotStart: SLOT.startsAt,
      slotEnd: SLOT.endsAt,
      emergency: false,
      calloutFeeCents: 9_900,
    });
    t.advance(SLOT_START - 2 * HOUR - t.now());
    const setOff = new Date(t.now()).toISOString();
    await pro(t, d, "ON_THE_WAY");
    t.advance(2 * HOUR);
    await pro(t, d, "STARTED");
    await quote(t, d, 15_000);
    const pending = (await status(t, d))["booking"] as Record<string, unknown>;
    expect(pending["finalQuote"]).toMatchObject({ state: "pending", revision: 1 });
    await answer(t, d, "approve");
    const now = await status(t, d);
    const view = now["booking"] as Record<string, unknown>;
    expect(view["setOffAt"]).toBe(setOff);
    expect(view["finalQuote"]).toEqual({
      totals: expect.objectContaining({
        itemsSubtotalCents: 15_000,
        totalCents: d.totals.totalCents + 5_712,
      }) as unknown,
      approvedCents: d.totals.totalCents,
      state: "approved",
      revision: 1,
    });
    // The status's own totals stay the call-out's; the page uses the approved price's.
    expect(now["totals"]).toEqual(d.totals);
  });

  it("getTrackLink mints a booking's `track` link once it is paid; a draft or another person's: NOT_FOUND", async () => {
    const t = setup();
    const draft = await bookingDraft(t);
    expect((await refusal(track(t, draft))).code).toBe("NOT_FOUND");
    const d = await booked(t);
    expect(await track(t, d)).toEqual({
      url: "https://pay.example.test/p/xyz",
      expiresAt: expect.any(String) as unknown,
    });
    expect(t.calls(t.fakes.auth, "createSecureLink").at(-1)).toEqual({
      purpose: "track",
      userId: USER,
      refType: "booking",
      refId: d.draftId,
      idempotencyKey: expect.stringMatching(/^track:[0-9a-f]{64}$/) as unknown,
    });
    expect((await refusal(track(t, d, OTHER_USER, key("t2")))).code).toBe("NOT_FOUND");
    expect(t.lines.join("\n")).not.toContain("pay.example.test");
  });
});
