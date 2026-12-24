import {
  authSecurityEvents,
  deliveryServiceEvents,
  reviewsDisputesEvents,
  walletPaymentsEvents,
} from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import { bookCourier } from "../src/courier";
import {
  APPROVAL,
  key,
  meta,
  MINUTE,
  must,
  preparing,
  ready,
  refusal,
  setup,
  staff,
  USER,
  OTHER_USER,
} from "./helpers";
import type { T } from "./helpers";

/**
 * The courier at ready and every over-cap path (§19 step 3; D-022, D-037). The fee shown is 800,
 * the cap 500, the ask minimum 100 and the ceiling without a reply 1500 (the settings' defaults).
 */

const SWEEP = "00000000-0000-7000-8000-000000000099";

/** Ready with the first quote at 800 (the draft's) and then `fees` at booking. */
async function readyWith(t: T, fees: number[]) {
  t.control.quotes = [800, ...fees];
  return ready(t);
}

const overCap = (t: T) =>
  must(t.events("delivery.over_cap")[0]).data as {
    orderId: string;
    extraCents: number;
    extraSummaryHash: string;
  };

const deliver = (
  t: T,
  type: "delivery.assigned" | "delivery.picked_up" | "delivery.delivered",
  orderId: string,
) =>
  t.deliver(deliveryServiceEvents[type], {
    deliveryId: must(t.order(orderId).deliveryId),
    orderId,
    provider: "uber_direct",
  });

describe("booking the courier at ready (§19 step 3)", () => {
  it("within the fee shown plus the cap: booked at once", async () => {
    const t = setup();
    const d = await readyWith(t, [1300]);
    const order = t.order(d.draftId);
    expect(order.deliveryBookedFeeCents).toBe(1300);
    expect(order.courierPending).toBe(false);
    expect(t.calls(t.fakes.delivery, "quote")).toHaveLength(2);
  });

  it("over the cap, then within it on the one re-quote: booked", async () => {
    const t = setup();
    const d = await readyWith(t, [1600, 1250]);
    expect(t.order(d.draftId).deliveryBookedFeeCents).toBe(1250);
    expect(t.events("delivery.over_cap")).toHaveLength(0);
  });

  it("a part above the cap under $1 is absorbed without asking, and ops told", async () => {
    const t = setup();
    const d = await readyWith(t, [1399, 1399]);
    expect(t.order(d.draftId).deliveryId).toBeDefined();
    expect(t.events("delivery.absorbed_over_cap")[0]?.data).toMatchObject({
      absorbedCents: 599,
      cause: "below_ask_minimum",
    });
  });

  it("$1 or more above the cap: the customer is asked about that part only", async () => {
    const t = setup();
    const d = await readyWith(t, [1500, 1500]);
    expect(overCap(t)).toMatchObject({ orderId: d.draftId, extraCents: 200 });
    expect(must(t.events("delivery.over_cap")[0]).data).toMatchObject({
      userId: USER,
      feeShownCents: 800,
      quoteCents: 1500,
    });
    expect(t.order(d.draftId).deliveryId).toBeUndefined();
    expect(t.calls(t.fakes.delivery, "book")).toHaveLength(0);
  });

  it("a failed booking stays pending and the sweep books it", async () => {
    const t = setup();
    t.fakes.delivery.failNext("book", { code: "UNAVAILABLE" });
    const d = await readyWith(t, [900]);
    expect(t.order(d.draftId).courierPending).toBe(true);
    await t.h.runDue(SWEEP);
    expect(t.order(d.draftId).deliveryBookedFeeCents).toBe(900);
  });

  it("two bookings at once (markReady and the sweep): one courier, never also a question", async () => {
    const t = setup();
    t.fakes.delivery.failNext("book", { code: "UNAVAILABLE" });
    const d = await readyWith(t, [900]);
    // That quote expired (cleared, as `book` does): the next attempt starts from a fresh quote.
    t.order(d.draftId).bookingQuoteId = undefined;
    // The next quotes: one within the cap, then one above it (and its re-quote).
    t.control.quotes = [800, 900, 900, 1500, 1500];
    await Promise.all([
      bookCourier(t.deps, d.draftId, meta().correlationId),
      bookCourier(t.deps, d.draftId, meta().correlationId),
    ]);
    const booked = new Set(t.calls(t.fakes.delivery, "book").map((c) => c["quoteId"]));
    expect(booked.size).toBe(2); // the quote whose booking failed, then one more only
    expect(t.order(d.draftId).deliveryId).toBeDefined();
    expect(t.events("delivery.over_cap")).toHaveLength(0);
    expect(t.order(d.draftId).overCap).toBeUndefined();
  });

  it("two bookings at once, both within the cap: one quote booked, never two couriers", async () => {
    const t = setup();
    t.fakes.delivery.failNext("book", { code: "UNAVAILABLE" });
    const d = await readyWith(t, [900]);
    t.order(d.draftId).bookingQuoteId = undefined;
    t.control.quotes = [800, 900, 900, 1000];
    await Promise.all([
      bookCourier(t.deps, d.draftId, meta().correlationId),
      bookCourier(t.deps, d.draftId, meta().correlationId),
    ]);
    const booked = new Set(t.calls(t.fakes.delivery, "book").map((c) => c["quoteId"]));
    expect(booked.size).toBe(2); // the quote whose booking failed, then one more only
    expect(t.order(d.draftId).settlements.filter((s) => s.kind === "cancel_delivery")).toEqual([]);
  });
});

describe("the customer's over-cap choices (D-022, D-074, D-079)", () => {
  it("pays the extra with the PIN: a second hold, then booked; both charged at completion", async () => {
    const t = setup();
    const d = await readyWith(t, [1500, 1500]);
    const oc = overCap(t);
    expect(
      (
        await refusal(
          t.h.requestExtraConfirmation(
            {
              orderId: d.draftId,
              userId: USER,
              summaryHash: "0".repeat(64),
              idempotencyKey: key(),
            },
            meta(),
          ),
        )
      ).code,
    ).toBe("SUMMARY_CHANGED");
    const out = (await t.h.requestExtraConfirmation(
      { orderId: d.draftId, userId: USER, summaryHash: oc.extraSummaryHash, idempotencyKey: key() },
      meta(),
    )) as { pinLinkUrl?: string };
    expect(out.pinLinkUrl).toMatch(/^https:/);
    expect(t.calls(t.fakes.auth, "createSecureLink").at(-1)).toMatchObject({
      amountCents: 200,
      summaryHash: oc.extraSummaryHash,
    });
    await t.deliver(authSecurityEvents["pin.verified"], {
      userId: USER,
      linkId: "00000000-0000-7000-8000-000000000077",
      approvalId: APPROVAL,
      refType: "order",
      refId: d.draftId,
      amountCents: 200,
      summaryHash: oc.extraSummaryHash,
    });
    expect(t.calls(t.fakes.wallet, "hold").at(-1)).toMatchObject({
      amountCents: 200,
      part: "delivery_extra",
    });
    expect(t.order(d.draftId).deliveryBookedFeeCents).toBe(1500);

    await deliver(t, "delivery.delivered", d.draftId); // out of order: assigned and picked up skipped
    const order = t.order(d.draftId);
    expect(order.status).toBe("COMPLETED");
    const captures = t.calls(t.fakes.wallet, "capture");
    expect(captures).toHaveLength(2);
    // The order's hold: fee shown 800 against its share of the booked fee (1300): subsidy 500.
    expect(captures[0]).toMatchObject({
      splits: { deliveryFeeShownCents: 800, deliveryBookedFeeCents: 1300 },
    });
    expect(captures[1]).toMatchObject({
      splits: { deliveryFeeShownCents: 200, deliveryBookedFeeCents: 200 },
    });
    const statuses = t.memory.state.statusEvents
      .filter((e) => e.refId === d.draftId)
      .map((e) => e.to);
    expect(statuses.slice(-4)).toEqual(["COURIER_ASSIGNED", "PICKED_UP", "DELIVERED", "COMPLETED"]);
  });

  it("switches to pickup: READY → READY_FOR_PICKUP, the delivery fee and its tax back, a pickup code", async () => {
    const t = setup();
    const d = await readyWith(t, [1500, 1500]);
    const out = (await t.h.chooseOverCapOption(
      { orderId: d.draftId, userId: USER, choice: "pickup", idempotencyKey: key() },
      meta(),
    )) as { status: string; refundCents: number };
    expect(out).toMatchObject({ status: "READY_FOR_PICKUP", refundCents: 800 + 96 });
    const order = t.order(d.draftId);
    expect(order.fulfilment).toBe("pickup");
    expect(order.totals.totalCents).toBe(3197 - 896);
    expect(t.calls(t.fakes.wallet, "release")[0]).toMatchObject({ amountCents: 896 });
    const readyEvent = t.events("order.ready").at(-1);
    expect(readyEvent?.data).toMatchObject({ fulfilment: "pickup" });
    const code = (readyEvent?.data as { pickupCode: string }).pickupCode;
    await t.h.verifyPickupCode(
      { ref: d.ref, pickupCode: code, actor: staff(), idempotencyKey: key() },
      meta(),
    );
    expect(t.order(d.draftId).status).toBe("COMPLETED");
    expect(t.calls(t.fakes.wallet, "capture")[0]).toMatchObject({
      splits: { deliveryFeeShownCents: 0 },
    });
  });

  it("cancels: everything back and the vendor paid for the prepared items", async () => {
    const t = setup();
    const d = await readyWith(t, [1500, 1500]);
    expect(
      (
        await refusal(
          t.h.chooseOverCapOption(
            { orderId: d.draftId, userId: OTHER_USER, choice: "cancel", idempotencyKey: key() },
            meta(),
          ),
        )
      ).code,
    ).toBe("NOT_FOUND");
    const out = await t.h.chooseOverCapOption(
      { orderId: d.draftId, userId: USER, choice: "cancel", idempotencyKey: key() },
      meta(),
    );
    expect(out).toMatchObject({ status: "CANCELLED", refundCents: 3197 });
    expect(t.calls(t.fakes.wallet, "release")[0]).toMatchObject({ amountCents: 3197 });
    expect(t.calls(t.fakes.wallet, "compensateVendor")[0]).toMatchObject({
      amountCents: 1997 - 100,
      reasonKind: "over_cap_cancel",
    });
    // The choice is closed: a second answer changes nothing.
    expect(
      (
        await refusal(
          t.h.chooseOverCapOption(
            { orderId: d.draftId, userId: USER, choice: "pickup", idempotencyKey: key() },
            meta(),
          ),
        )
      ).code,
    ).toBe("INVALID_TRANSITION");
  });

  it("no reply, rise up to $15: booked anyway, absorbed, ops told", async () => {
    const t = setup();
    const d = await readyWith(t, [2300, 2300]);
    t.advance(9 * MINUTE);
    await t.h.runDue(SWEEP);
    expect(t.order(d.draftId).deliveryId).toBeUndefined();
    t.advance(2 * MINUTE);
    await t.h.runDue(SWEEP);
    expect(t.order(d.draftId).deliveryBookedFeeCents).toBe(2300);
    expect(t.events("delivery.absorbed_over_cap")[0]?.data).toMatchObject({
      absorbedCents: 1500,
      cause: "no_reply",
    });
  });

  it("no reply, rise above $15: not booked, full refund, vendor paid, ops told", async () => {
    const t = setup();
    const d = await readyWith(t, [2301, 2301]);
    t.advance(11 * MINUTE);
    await t.h.runDue(SWEEP);
    expect(t.order(d.draftId).status).toBe("CANCELLED");
    expect(t.calls(t.fakes.delivery, "book")).toHaveLength(0);
    expect(t.calls(t.fakes.wallet, "release")[0]).toMatchObject({ amountCents: 3197 });
    expect(t.calls(t.fakes.wallet, "compensateVendor")).toHaveLength(1);
    expect(t.events("delivery.over_cap_cancelled")[0]?.data).toMatchObject({
      riseCents: 1501,
      refundCents: 3197,
      cause: "no_reply",
    });
  });

  it("an agreed extra not paid in time is treated as no reply; a late payment goes back", async () => {
    const t = setup();
    t.control.card = undefined;
    const d = await readyWithLink(t);
    const oc = overCap(t);
    await t.h.requestExtraConfirmation(
      { orderId: d.draftId, userId: USER, summaryHash: oc.extraSummaryHash, idempotencyKey: key() },
      meta(),
    );
    t.advance(31 * MINUTE);
    await t.h.runDue(SWEEP);
    expect(t.events("delivery.absorbed_over_cap")[0]?.data).toMatchObject({
      cause: "payment_not_completed",
    });
    await t.deliver(walletPaymentsEvents["payment.succeeded"], {
      userId: USER,
      refType: "order",
      refId: d.draftId,
      amountCents: 200,
      method: "link",
    });
    expect(t.calls(t.fakes.wallet, "refund").at(-1)).toMatchObject({ amountCents: 200 });
  });

  it("the wallet's LINK_EXPIRED for the extra (D-152): SUMMARY_CHANGED, the choice left to the page or the no-reply rule", async () => {
    const t = setup();
    t.control.card = undefined;
    const d = await readyWithLink(t);
    const oc = overCap(t);
    t.control.linkRefusal = "LINK_EXPIRED";
    const yes = { orderId: d.draftId, userId: USER, summaryHash: oc.extraSummaryHash };
    expect(
      (await refusal(t.h.requestExtraConfirmation({ ...yes, idempotencyKey: key() }, meta()))).code,
    ).toBe("SUMMARY_CHANGED");
    // Nothing changed: the order waits for the choice, which the no-reply rule closes in time.
    expect(t.order(d.draftId)).toMatchObject({ status: "READY" });
    expect(t.order(d.draftId).overCap?.payBy).toBeUndefined();
  });

  it("the extra's PIN link already used, voided or expired (IDEMPOTENCY_KEY_REUSED, D-164 amended): SUMMARY_CHANGED, nothing changed, as for LINK_EXPIRED", async () => {
    const t = setup();
    t.control.quotes = [800, 1500, 1500];
    const d = await ready(t);
    const oc = overCap(t);
    const before = JSON.stringify(t.order(d.draftId));
    t.fakes.auth.failNext("createSecureLink", { code: "IDEMPOTENCY_KEY_REUSED" });
    const yes = { orderId: d.draftId, userId: USER, summaryHash: oc.extraSummaryHash };
    expect(
      (await refusal(t.h.requestExtraConfirmation({ ...yes, idempotencyKey: key() }, meta()))).code,
    ).toBe("SUMMARY_CHANGED");
    // The choice stays open for the page or the no-reply rule; the order is not touched.
    expect(JSON.stringify(t.order(d.draftId))).toBe(before);
    expect(t.order(d.draftId).overCap?.payBy).toBeUndefined();
  });

  it("a long-lived payment link never holds the extra's wait past the summary's life", async () => {
    const t = setup();
    t.control.card = undefined;
    const d = await readyWithLink(t);
    const oc = overCap(t);
    t.control.linkMinutes = 600;
    await t.h.requestExtraConfirmation(
      { orderId: d.draftId, userId: USER, summaryHash: oc.extraSummaryHash, idempotencyKey: key() },
      meta(),
    );
    t.advance(31 * MINUTE); // summaryTtlMin is 30
    await t.h.runDue(SWEEP);
    expect(t.events("delivery.absorbed_over_cap")[0]?.data).toMatchObject({
      cause: "payment_not_completed",
    });
  });
});

/** A payment-link order at READY with an open over-cap choice (extra 200). */
async function readyWithLink(t: T) {
  t.control.quotes = [800, 1500, 1500];
  const d = await preparingByLink(t);
  await t.h.markReady({ ref: d.ref, actor: staff(), idempotencyKey: key() }, meta());
  return d;
}

async function preparingByLink(t: T) {
  const { draft } = await import("./helpers");
  const d = await draft(t);
  await t.h.requestConfirmation(
    { draftId: d.draftId, summaryHash: d.summaryHash, idempotencyKey: key() },
    meta(),
  );
  await t.deliver(walletPaymentsEvents["payment.succeeded"], {
    userId: USER,
    refType: "order",
    refId: d.draftId,
    amountCents: d.totals.totalCents,
    method: "link",
  });
  await t.h.accept({ ref: d.ref, actor: staff(), idempotencyKey: key() }, meta());
  return d;
}

describe("after the courier (§5, §12, §20)", () => {
  it("never arrived: everything back, delivery and service fees included", async () => {
    const t = setup();
    const d = await readyWith(t, [900]);
    await deliver(t, "delivery.picked_up", d.draftId);
    await t.deliver(deliveryServiceEvents["delivery.failed"], {
      deliveryId: must(t.order(d.draftId).deliveryId),
      orderId: d.draftId,
      provider: "uber_direct",
      reasonCode: "courier_lost",
    });
    expect(t.order(d.draftId).status).toBe("DELIVERY_FAILED");
    expect(t.calls(t.fakes.wallet, "release")[0]).toMatchObject({ amountCents: 3197 });
  });

  it("a staff cancellation once a courier is booked keeps the items and the courier fee", async () => {
    const t = setup();
    const d = await readyWith(t, [900]);
    await deliver(t, "delivery.assigned", d.draftId);
    const out = await t.h.cancel(
      {
        refId: d.draftId,
        by: "staff",
        reason: "customer called",
        confirm: true,
        idempotencyKey: key(),
      },
      meta(),
    );
    expect(out).toMatchObject({ refundCents: 3197 - 1997 - 24 - 800 - 96 });
    expect(t.calls(t.fakes.delivery, "cancel")).toHaveLength(1);
  });

  it("the extra never takes Dovo Points (D-089 item 5: points only on the order's own part), even with points on", async () => {
    const t = setup();
    t.deps.pointsEnabled = true;
    const d = await readyWith(t, [1500, 1500]);
    const oc = overCap(t);
    await t.h.requestExtraConfirmation(
      { orderId: d.draftId, userId: USER, summaryHash: oc.extraSummaryHash, idempotencyKey: key() },
      meta(),
    );
    // The card amount less a point: confirms nothing, places no hold.
    await t.deliver(authSecurityEvents["pin.verified"], {
      userId: USER,
      linkId: "00000000-0000-7000-8000-000000000077",
      approvalId: APPROVAL,
      refType: "order",
      refId: d.draftId,
      amountCents: oc.extraCents - 100,
      summaryHash: oc.extraSummaryHash,
      savedCardId: "00000000-0000-7000-8000-0000000000c7",
      pointsUsed: 1,
    });
    expect(t.calls(t.fakes.wallet, "hold").filter((h) => h["part"] === "delivery_extra")).toEqual(
      [],
    );
    expect(t.order(d.draftId).overCap?.extraPaid).not.toBe(true);
  });

  it("a courier cancel refused for good never holds back the customer's money; a passing failure is retried", async () => {
    const t = setup();
    const d = await readyWith(t, [1500, 1500]);
    const oc = overCap(t);
    await t.h.requestExtraConfirmation(
      { orderId: d.draftId, userId: USER, summaryHash: oc.extraSummaryHash, idempotencyKey: key() },
      meta(),
    );
    await t.deliver(authSecurityEvents["pin.verified"], {
      userId: USER,
      linkId: "00000000-0000-7000-8000-000000000077",
      approvalId: APPROVAL,
      refType: "order",
      refId: d.draftId,
      amountCents: 200,
      summaryHash: oc.extraSummaryHash,
    });
    const extraHold = must(t.order(d.draftId).overCap?.extraHoldId);
    await deliver(t, "delivery.assigned", d.draftId);
    // The courier has the bag already: delivery-service refuses the cancel, for good.
    t.fakes.delivery.failNext("cancel", { code: "INVALID_TRANSITION" });
    await t.h.cancel(
      {
        refId: d.draftId,
        by: "staff",
        reason: "customer called",
        confirm: true,
        idempotencyKey: key(),
      },
      meta(),
    );
    expect(t.calls(t.fakes.wallet, "release").some((r) => r["holdId"] === extraHold)).toBe(true);
    const steps = () => t.order(d.draftId).settlements;
    expect(steps().filter((s) => s.done !== true)).toMatchObject([
      { kind: "cancel_delivery", refused: true },
    ]);
    expect(t.lines.some((l) => l.includes("settlement refused"))).toBe(true);
    await t.h.runDue(SWEEP);
    expect(t.calls(t.fakes.delivery, "cancel")).toHaveLength(1);
    // Staff told, once: nothing is left to do.
    expect(steps().every((s) => s.done === true)).toBe(true);
    expect(t.alerts.map((a) => a.record)).toMatchObject([
      { kind: "settlement_refused", count: 1, refId: d.draftId, step: "cancel_delivery" },
    ]);

    // UNAVAILABLE (twice: the call and its one retry) passes: still pending, the sweep takes it.
    const u = setup();
    const e = await readyWith(u, [900]);
    await deliver(u, "delivery.assigned", e.draftId);
    u.fakes.delivery.failNext("cancel", { code: "UNAVAILABLE" });
    u.fakes.delivery.failNext("cancel", { code: "UNAVAILABLE" });
    await u.h.cancel(
      {
        refId: e.draftId,
        by: "staff",
        reason: "customer called",
        confirm: true,
        idempotencyKey: key(),
      },
      meta(),
    );
    const step = () =>
      must(u.order(e.draftId).settlements.find((s) => s.kind === "cancel_delivery"));
    expect(step().done).not.toBe(true);
    await u.h.runDue(SWEEP);
    expect(step().done).toBe(true);
    expect(u.calls(u.fakes.delivery, "cancel")).toHaveLength(3);
  });

  it("a dispute's refund after completion carries the staff approvals to the wallet", async () => {
    const t = setup();
    const d = await readyWith(t, [900]);
    await deliver(t, "delivery.delivered", d.draftId);
    const resolved = {
      disputeId: "00000000-0000-7000-8000-000000000055",
      refType: "order" as const,
      refId: d.draftId,
      vendorId: t.order(d.draftId).vendorId,
      outcome: "partial_refund" as const,
      refundCents: 500,
      liable: "vendor" as const,
      approvalIds: [APPROVAL],
    };
    const first = await t.deliver(reviewsDisputesEvents["dispute.resolved"], resolved);
    await t.deliver(reviewsDisputesEvents["dispute.resolved"], resolved, first.envelope);
    const refunds = t.calls(t.fakes.wallet, "refund");
    expect(refunds).toHaveLength(1);
    expect(refunds[0]).toMatchObject({
      amountCents: 500,
      reasonKind: "dispute_outcome",
      approvalIds: [APPROVAL],
    });
    // The one-use approval is not kept once the wallet has it.
    expect(JSON.stringify(t.order(d.draftId).settlements)).not.toContain(APPROVAL);
  });

  it("a delivery event for a step already passed changes nothing", async () => {
    const t = setup();
    const d = await preparing(t);
    await t.h.markReady({ ref: d.ref, actor: staff(), idempotencyKey: key() }, meta());
    await deliver(t, "delivery.delivered", d.draftId);
    await deliver(t, "delivery.assigned", d.draftId);
    expect(t.order(d.draftId).status).toBe("COMPLETED");
    expect(t.calls(t.fakes.wallet, "capture")).toHaveLength(1);
  });
});
