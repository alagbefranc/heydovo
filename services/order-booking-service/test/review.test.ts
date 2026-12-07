import {
  authSecurityEvents,
  deliveryServiceEvents,
  walletPaymentsEvents,
} from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import {
  APPROVAL,
  draft,
  key,
  meta,
  MINUTE,
  must,
  preparing,
  ready,
  setup,
  staff,
  USER,
} from "./helpers";
import type { T } from "./helpers";

/**
 * The step 13 review's findings (docs/overnight/step-13-decisions.md, "Review"): link payments
 * charged at fulfilment, a courier booking after an over-cap decision retried, a paid extra given
 * back, a late extra payment refunded, the unclaimed timeout, a sweep that reaches every order, a
 * booking retried with the same quote and key, and who may cancel through which door.
 */

const SWEEP = "00000000-0000-7000-8000-000000000099";
const LINK_HOLD = "00000000-0000-7000-8000-00000000aa01";
const EXTRA_HOLD = "00000000-0000-7000-8000-00000000aa02";

const holdCreated = (t: T, orderId: string, holdId: string, amountCents: number) =>
  t.deliver(walletPaymentsEvents["hold.created"], {
    holdId,
    userId: USER,
    refType: "order",
    refId: orderId,
    amountCents,
  });

const linkPaid = (t: T, orderId: string, amountCents: number) =>
  t.deliver(walletPaymentsEvents["payment.succeeded"], {
    userId: USER,
    refType: "order",
    refId: orderId,
    amountCents,
    method: "link",
  });

const courier = (
  t: T,
  type: "delivery.assigned" | "delivery.picked_up" | "delivery.delivered",
  orderId: string,
) =>
  t.deliver(deliveryServiceEvents[type], {
    deliveryId: must(t.order(orderId).deliveryId),
    orderId,
    provider: "uber_direct",
  });

/** A payment-link order, paid, accepted: PREPARING. */
async function preparingByLink(t: T, options: { fulfilment?: "delivery" | "pickup" } = {}) {
  t.control.card = undefined;
  const d = await draft(t, options);
  await t.h.requestConfirmation(
    { draftId: d.draftId, summaryHash: d.summaryHash, idempotencyKey: key() },
    meta(),
  );
  await linkPaid(t, d.draftId, d.totals.totalCents);
  await t.h.accept({ ref: d.ref, actor: staff(), idempotencyKey: key() }, meta());
  return d;
}

const overCapHash = (t: T) =>
  (must(t.events("delivery.over_cap")[0]).data as { extraSummaryHash: string }).extraSummaryHash;

describe("a pay-by-link order is charged at fulfilment (§6)", () => {
  it("the link's hold (hold.created) is captured with the order's splits at completion", async () => {
    const t = setup();
    t.control.quotes = [800, 900];
    const d = await preparingByLink(t);
    await holdCreated(t, d.draftId, LINK_HOLD, d.totals.totalCents);
    await t.h.markReady({ ref: d.ref, actor: staff(), idempotencyKey: key() }, meta());
    await courier(t, "delivery.delivered", d.draftId);
    expect(t.order(d.draftId).status).toBe("COMPLETED");
    const captures = t.calls(t.fakes.wallet, "capture");
    expect(captures).toHaveLength(1);
    expect(captures[0]).toMatchObject({
      holdId: LINK_HOLD,
      splits: { itemsSubtotalCents: 1997, serviceFeeCents: 250, deliveryFeeShownCents: 800 },
    });
  });

  it("a hold.created arriving after completion is captured then", async () => {
    const t = setup();
    t.control.quotes = [800, 900];
    const d = await preparingByLink(t);
    await t.h.markReady({ ref: d.ref, actor: staff(), idempotencyKey: key() }, meta());
    await courier(t, "delivery.delivered", d.draftId);
    expect(t.calls(t.fakes.wallet, "capture")).toHaveLength(0);
    await t.h.runDue(SWEEP);
    expect(t.calls(t.fakes.wallet, "capture")).toHaveLength(0);
    await holdCreated(t, d.draftId, LINK_HOLD, d.totals.totalCents);
    expect(t.calls(t.fakes.wallet, "capture")).toEqual([
      expect.objectContaining({ holdId: LINK_HOLD }),
    ]);
    expect(t.order(d.draftId).settlements.every((s) => s.done === true)).toBe(true);
  });

  it("a staff cancellation after accept refunds the rest and charges the kept part", async () => {
    const t = setup();
    const d = await preparingByLink(t);
    await holdCreated(t, d.draftId, LINK_HOLD, d.totals.totalCents);
    await t.h.cancel(
      {
        refId: d.draftId,
        by: "staff",
        reason: "store closed",
        confirm: true,
        idempotencyKey: key(),
      },
      meta(),
    );
    expect(t.calls(t.fakes.wallet, "refund")[0]).toMatchObject({ amountCents: 1176 });
    expect(t.calls(t.fakes.wallet, "capture")[0]).toMatchObject({
      holdId: LINK_HOLD,
      splits: { itemsSubtotalCents: 1997, serviceFeeCents: 0 },
    });
  });

  it("an extra paid by link is captured from its own hold", async () => {
    const t = setup();
    t.control.quotes = [800, 1500, 1500];
    const d = await preparingByLink(t);
    await holdCreated(t, d.draftId, LINK_HOLD, d.totals.totalCents);
    await t.h.markReady({ ref: d.ref, actor: staff(), idempotencyKey: key() }, meta());
    await t.h.requestExtraConfirmation(
      { orderId: d.draftId, userId: USER, summaryHash: overCapHash(t), idempotencyKey: key() },
      meta(),
    );
    await linkPaid(t, d.draftId, 200);
    await holdCreated(t, d.draftId, EXTRA_HOLD, 200);
    expect(t.order(d.draftId).deliveryId).toBeDefined();
    await courier(t, "delivery.delivered", d.draftId);
    const captures = t.calls(t.fakes.wallet, "capture");
    expect(captures).toHaveLength(2);
    expect(captures[0]).toMatchObject({
      holdId: LINK_HOLD,
      splits: { deliveryFeeShownCents: 800, deliveryBookedFeeCents: 1300 },
    });
    expect(captures[1]).toMatchObject({
      holdId: EXTRA_HOLD,
      splits: { deliveryFeeShownCents: 200, deliveryBookedFeeCents: 200 },
    });
  });
});

describe("the courier after an over-cap decision (D-022, D-037)", () => {
  it("an extra paid with the PIN whose booking fails is booked by the sweep", async () => {
    const t = setup();
    t.control.quotes = [800, 1500, 1500];
    const d = await ready(t);
    await t.h.requestExtraConfirmation(
      { orderId: d.draftId, userId: USER, summaryHash: overCapHash(t), idempotencyKey: key() },
      meta(),
    );
    t.fakes.delivery.failNext("book", { code: "UNAVAILABLE" });
    t.fakes.delivery.failNext("book", { code: "UNAVAILABLE" });
    await t.deliver(authSecurityEvents["pin.verified"], {
      userId: USER,
      linkId: "00000000-0000-7000-8000-000000000077",
      approvalId: APPROVAL,
      refType: "order",
      refId: d.draftId,
      amountCents: 200,
      summaryHash: overCapHash(t),
    });
    expect(t.order(d.draftId).deliveryId).toBeUndefined();
    await t.h.runDue(SWEEP);
    expect(t.order(d.draftId).deliveryBookedFeeCents).toBe(1500);
    // The same quote, under the same key, every time.
    const books = t.calls(t.fakes.delivery, "book");
    expect(new Set(books.map((b) => b["idempotencyKey"])).size).toBe(1);
  });

  it("absorbed after no reply, a failed booking is booked by the sweep", async () => {
    const t = setup();
    t.control.quotes = [800, 2300, 2300];
    const d = await ready(t);
    t.advance(11 * MINUTE);
    t.fakes.delivery.failNext("book", { code: "UNAVAILABLE" });
    t.fakes.delivery.failNext("book", { code: "UNAVAILABLE" });
    await t.h.runDue(SWEEP);
    expect(t.order(d.draftId).deliveryId).toBeUndefined();
    await t.h.runDue(SWEEP);
    expect(t.order(d.draftId).deliveryBookedFeeCents).toBe(2300);
  });
});

describe("booking the courier: one quote, one key (rule 9)", () => {
  it("a retry books the same quote under the same key, never a fresh one", async () => {
    const t = setup();
    t.control.quotes = [800, 900];
    t.fakes.delivery.failNext("book", { code: "UNAVAILABLE" });
    t.fakes.delivery.failNext("book", { code: "UNAVAILABLE" });
    const d = await ready(t);
    await t.h.runDue(SWEEP);
    expect(t.order(d.draftId).deliveryId).toBeDefined();
    const books = t.calls(t.fakes.delivery, "book");
    expect(
      new Set(books.map((b) => `${String(b["quoteId"])}|${String(b["idempotencyKey"])}`)).size,
    ).toBe(1);
    expect(t.calls(t.fakes.delivery, "quote")).toHaveLength(2);
  });

  it("an expired quote is re-quoted and decided again: above the cap the customer is asked", async () => {
    const t = setup();
    t.control.quotes = [800, 900, 1500];
    t.fakes.delivery.failNext("book", { code: "QUOTE_EXPIRED" });
    const d = await ready(t);
    expect(t.order(d.draftId).deliveryId).toBeUndefined();
    expect(t.events("delivery.over_cap")).toHaveLength(1);
    expect(t.calls(t.fakes.delivery, "book")).toHaveLength(1);
  });
});

describe("a paid extra is never kept when the courier does not come (§12)", () => {
  async function extraPaidByPin(t: T) {
    t.control.quotes = [800, 1500, 1500];
    const d = await ready(t);
    await t.h.requestExtraConfirmation(
      { orderId: d.draftId, userId: USER, summaryHash: overCapHash(t), idempotencyKey: key() },
      meta(),
    );
    await t.deliver(authSecurityEvents["pin.verified"], {
      userId: USER,
      linkId: "00000000-0000-7000-8000-000000000077",
      approvalId: APPROVAL,
      refType: "order",
      refId: d.draftId,
      amountCents: 200,
      summaryHash: overCapHash(t),
    });
    return d;
  }

  it("never arrived: the extra's own hold is released too", async () => {
    const t = setup();
    const d = await extraPaidByPin(t);
    const extraHold = must(t.order(d.draftId).overCap?.extraHoldId);
    await courier(t, "delivery.picked_up", d.draftId);
    await t.deliver(deliveryServiceEvents["delivery.failed"], {
      deliveryId: must(t.order(d.draftId).deliveryId),
      orderId: d.draftId,
      provider: "uber_direct",
      reasonCode: "courier_lost",
    });
    const releases = t.calls(t.fakes.wallet, "release");
    expect(releases).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ amountCents: 3197 }),
        expect.objectContaining({ holdId: extraHold }),
      ]),
    );
    expect(t.events("order.cancelled").at(-1)?.data).toMatchObject({ refundCents: 3197 + 200 });
  });

  it("never arrived, the extra paid by link: the extra is refunded", async () => {
    const t = setup();
    t.control.quotes = [800, 1500, 1500];
    const d = await preparingByLink(t);
    await t.h.markReady({ ref: d.ref, actor: staff(), idempotencyKey: key() }, meta());
    await t.h.requestExtraConfirmation(
      { orderId: d.draftId, userId: USER, summaryHash: overCapHash(t), idempotencyKey: key() },
      meta(),
    );
    await linkPaid(t, d.draftId, 200);
    await courier(t, "delivery.picked_up", d.draftId);
    await t.deliver(deliveryServiceEvents["delivery.failed"], {
      deliveryId: must(t.order(d.draftId).deliveryId),
      orderId: d.draftId,
      provider: "uber_direct",
      reasonCode: "courier_lost",
    });
    const refunds = t.calls(t.fakes.wallet, "refund").map((r) => r["amountCents"]);
    expect(refunds.sort()).toEqual([200, 3197].sort());
  });
});

describe("an extra paid after its choice closed goes back (D-022)", () => {
  async function linkIssued(t: T) {
    t.control.quotes = [800, 1500, 1500];
    const d = await preparingByLink(t);
    await t.h.markReady({ ref: d.ref, actor: staff(), idempotencyKey: key() }, meta());
    await t.h.requestExtraConfirmation(
      { orderId: d.draftId, userId: USER, summaryHash: overCapHash(t), idempotencyKey: key() },
      meta(),
    );
    return d;
  }

  it("switched to pickup, then the extra's link paid: refunded", async () => {
    const t = setup();
    const d = await linkIssued(t);
    await t.h.chooseOverCapOption(
      { orderId: d.draftId, userId: USER, choice: "pickup", idempotencyKey: key() },
      meta(),
    );
    await linkPaid(t, d.draftId, 200);
    expect(t.order(d.draftId).status).toBe("READY_FOR_PICKUP");
    expect(t.calls(t.fakes.wallet, "refund").map((r) => r["amountCents"])).toContain(200);
  });

  it("cancelled, then the extra's link paid: refunded", async () => {
    const t = setup();
    const d = await linkIssued(t);
    await t.h.chooseOverCapOption(
      { orderId: d.draftId, userId: USER, choice: "cancel", idempotencyKey: key() },
      meta(),
    );
    await linkPaid(t, d.draftId, 200);
    expect(t.calls(t.fakes.wallet, "refund").map((r) => r["amountCents"])).toContain(200);
    expect(t.calls(t.fakes.delivery, "book")).toHaveLength(0);
  });

  it("a payment that matches nothing is reported, never silently dropped", async () => {
    const t = setup();
    const d = await preparingByLink(t);
    await linkPaid(t, d.draftId, 4242);
    expect(t.lines.some((l) => l.includes("unmatched payment"))).toBe(true);
  });
});

describe("unclaimed pickup orders (§5, §12)", () => {
  it("not collected within pickupHoldMinutes: UNCLAIMED, the items charged, the rest released", async () => {
    const t = setup();
    const d = await ready(t, { fulfilment: "pickup" });
    t.advance(119 * MINUTE);
    await t.h.runDue(SWEEP);
    expect(t.order(d.draftId).status).toBe("READY_FOR_PICKUP");
    t.advance(2 * MINUTE);
    await t.h.runDue(SWEEP);
    const order = t.order(d.draftId);
    expect(order.status).toBe("UNCLAIMED");
    expect(order.pickupCodeHash).toBeUndefined();
    expect(t.calls(t.fakes.wallet, "release")[0]).toMatchObject({ amountCents: 250 + 30 });
    expect(t.calls(t.fakes.wallet, "capture")[0]).toMatchObject({
      splits: { itemsSubtotalCents: 1997, serviceFeeCents: 0 },
    });
    expect(t.events("order.cancelled").at(-1)?.data).toMatchObject({ by: "system" });
  });
});

describe("the sweep reaches every open order", () => {
  it("more than one page of open orders: every one is handled", async () => {
    const t = setup();
    const ids: string[] = [];
    for (let i = 0; i < 205; i++) ids.push((await draft(t, { fulfilment: "pickup" })).draftId);
    t.advance(31 * MINUTE);
    await t.h.runDue(SWEEP);
    expect(ids.every((id) => t.order(id).status === "EXPIRED")).toBe(true);
  });
});

describe("cancel: who may cancel through which door", () => {
  it("the customer doors cancel only as the customer; the admin door only as staff", async () => {
    const t = setup();
    const d = await preparing(t);
    const input = (by: string) => ({
      refId: d.draftId,
      by,
      reason: "x",
      confirm: true,
      idempotencyKey: key(),
    });
    const asUser = t.h.cancelAs(["user"]);
    const asStaff = t.h.cancelAs(["staff"]);
    for (const by of ["staff", "vendor", "system"]) {
      await expect(asUser(input(by), meta())).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    }
    await expect(asStaff(input("user"), meta())).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
    });
    expect(t.order(d.draftId).status).toBe("PREPARING");
    await expect(asStaff(input("staff"), meta())).resolves.toMatchObject({ cancelled: true });
  });
});
