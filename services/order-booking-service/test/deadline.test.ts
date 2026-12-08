import {
  authSecurityEvents,
  deliveryServiceEvents,
  walletPaymentsEvents,
} from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import { HOLD_CANCEL_AFTER_MS } from "../src/deadline";
import {
  bookingDraft,
  confirmedWith,
  draft,
  key,
  meta,
  MINUTE,
  must,
  pinVerified,
  preparing,
  ready,
  setup,
  staff,
  USER,
} from "./helpers";
import type { T } from "./helpers";

/**
 * The hold deadline (the owner, 2026-12-08, option C): Stripe cancels an uncaptured card
 * authorisation about 7 days after it is made, so an order still holding one for its own part is
 * cancelled by the system 6 days after it became CONFIRMED, the whole hold given back, the courier
 * cancelled, `order.cancelled` published and ops told. Nothing is ever charged and the vendor is
 * not compensated on this path. Bookings are left alone.
 */

const SWEEP = "00000000-0000-7000-8000-000000000099";
const LINK_HOLD = "00000000-0000-7000-8000-00000000aa01";
const DAY = 24 * 60 * MINUTE;

const confirmedAt = (t: T, orderId: string): number =>
  must(
    t.memory.state.statusEvents.find(
      (e) => e.refType === "order" && e.refId === orderId && e.to === "CONFIRMED",
    ),
  ).at.getTime();

/** Sets the clock to `ms`. */
const at = (t: T, ms: number) => {
  t.advance(ms - t.now());
};

/** The sweep run at exactly `ms`. */
async function sweepAt(t: T, ms: number) {
  at(t, ms);
  await t.h.runDue(SWEEP);
}

const live = (t: T, orderId: string) => must(t.memory.state.orders.find((o) => o.id === orderId));

const deadlineLogs = (t: T, code: string) =>
  t.lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l["code"] === code);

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

/**
 * A PIN order confirmed 10 minutes after its draft was made, so the draft's creation and the
 * CONFIRMED status event differ (the deadline counts from the second).
 */
async function confirmedLater(t: T) {
  const d = await draft(t);
  t.advance(5 * MINUTE);
  await t.h.requestConfirmation(
    { draftId: d.draftId, summaryHash: d.summaryHash, idempotencyKey: key("confirm") },
    meta(),
  );
  t.advance(5 * MINUTE);
  await pinVerified(t, d.draftId, d.totals.totalCents, d.summaryHash);
  expect(t.order(d.draftId).status).toBe("CONFIRMED");
  return d;
}

/** As if the acceptance timeout's auto-cancel kept failing: the order stays CONFIRMED. */
const acceptTimeoutStuck = (t: T, orderId: string) => {
  live(t, orderId).acceptDeadline = undefined;
};

/** Everything the rule gives back, and nothing charged or paid to the vendor. */
function expectWholeGiveBack(t: T, orderId: string) {
  expect(t.calls(t.fakes.wallet, "capture")).toEqual([]);
  expect(t.calls(t.fakes.wallet, "compensateVendor")).toEqual([]);
  const order = t.order(orderId);
  expect(order.status).toBe("CANCELLED");
  expect(order.settlements.every((s) => s.done === true)).toBe(true);
}

function expectCancelledEvent(t: T, orderId: string, reason: string, refundCents: number) {
  const cancelled = t.events("order.cancelled");
  expect(cancelled).toHaveLength(1);
  expect(cancelled[0]?.data).toEqual({
    orderId,
    ref: t.order(orderId).ref,
    by: "system",
    reason,
    refundCents,
  });
  expect(cancelled[0]?.actor).toEqual({ kind: "system" });
}

/** One error line per order cancelled, with the code and the order id only. */
function expectOpsTold(t: T, orderId: string) {
  const logs = deadlineLogs(t, "hold_deadline_cancelled");
  expect(logs).toHaveLength(1);
  expect(logs[0]).toMatchObject({ level: "error", orderId });
  expect(Object.keys(must(logs[0])).sort()).toEqual(
    ["code", "correlationId", "level", "message", "orderId", "service", "time"].sort(),
  );
}

describe("the hold deadline (option C, 2026-12-08)", () => {
  it("is 6 days: a day before Stripe's 7", () => {
    expect(HOLD_CANCEL_AFTER_MS).toBe(6 * 24 * 60 * 60 * 1000);
  });

  it("CONFIRMED (its accept timeout stuck): untouched 1 ms before 6 days after CONFIRMED, cancelled at 6 days with the whole hold released", async () => {
    const t = setup();
    const d = await confirmedLater(t);
    acceptTimeoutStuck(t, d.draftId);
    const confirmed = confirmedAt(t, d.draftId);
    const holdId = must(t.order(d.draftId).holdId);

    await sweepAt(t, confirmed + HOLD_CANCEL_AFTER_MS - 1);
    expect(t.order(d.draftId).status).toBe("CONFIRMED");
    expect(t.calls(t.fakes.wallet, "release")).toEqual([]);
    expect(t.events("order.cancelled")).toEqual([]);
    expect(deadlineLogs(t, "hold_deadline_cancelled")).toEqual([]);

    await sweepAt(t, confirmed + HOLD_CANCEL_AFTER_MS);
    expect(t.calls(t.fakes.wallet, "release")).toEqual([
      { holdId, amountCents: d.totals.totalCents, idempotencyKey: `${d.draftId}:hold-deadline` },
    ]);
    expectWholeGiveBack(t, d.draftId);
    expectCancelledEvent(t, d.draftId, "not accepted in time", d.totals.totalCents);
    const last = t.memory.state.statusEvents.filter((e) => e.refId === d.draftId).at(-1);
    expect(last).toMatchObject({
      from: "CONFIRMED",
      to: "CANCELLED",
      actorKind: "system",
      reason: "hold_deadline",
    });
    expectOpsTold(t, d.draftId);
  });

  it("accepted, never marked ready (PREPARING): the whole hold released, nothing kept for the prepared items", async () => {
    const t = setup();
    const d = await preparing(t);
    const confirmed = confirmedAt(t, d.draftId);
    await sweepAt(t, confirmed + HOLD_CANCEL_AFTER_MS - 1);
    expect(t.order(d.draftId).status).toBe("PREPARING");
    expect(t.calls(t.fakes.wallet, "release")).toEqual([]);

    await sweepAt(t, confirmed + HOLD_CANCEL_AFTER_MS);
    expect(t.calls(t.fakes.wallet, "release")).toEqual([
      expect.objectContaining({ amountCents: d.totals.totalCents }),
    ]);
    expectWholeGiveBack(t, d.draftId);
    // No customer wording names this cause yet (docs/PENDING.md): agent-orchestrator texts nothing.
    expectCancelledEvent(t, d.draftId, "not ready in time", d.totals.totalCents);
    expectOpsTold(t, d.draftId);
  });

  it("READY with the courier booking pending and retried by the sweep: cancelled at 6 days, and no booking tried after", async () => {
    const t = setup();
    const d = await preparing(t);
    // No store phone at ready: delivery-service books nothing, and the sweep retries every minute.
    t.control.storeContact = undefined;
    await t.h.markReady({ ref: d.ref, actor: staff(), idempotencyKey: key("ready") }, meta());
    expect(t.order(d.draftId)).toMatchObject({ status: "READY", courierPending: true });
    const confirmed = confirmedAt(t, d.draftId);

    await sweepAt(t, confirmed + HOLD_CANCEL_AFTER_MS - 1);
    expect(t.order(d.draftId)).toMatchObject({ status: "READY", courierPending: true });
    const booked = t.calls(t.fakes.delivery, "book").length;
    expect(booked).toBeGreaterThan(1);

    await sweepAt(t, confirmed + HOLD_CANCEL_AFTER_MS);
    expect(t.calls(t.fakes.delivery, "book")).toHaveLength(booked);
    expect(t.order(d.draftId).courierPending).toBe(false);
    expect(t.calls(t.fakes.wallet, "release")).toEqual([
      expect.objectContaining({ amountCents: d.totals.totalCents }),
    ]);
    expect(t.calls(t.fakes.delivery, "cancel")).toEqual([]);
    expectWholeGiveBack(t, d.draftId);
    expectCancelledEvent(t, d.draftId, "delivery failed", d.totals.totalCents);
    await t.h.runDue(SWEEP);
    expect(t.calls(t.fakes.delivery, "book")).toHaveLength(booked);
  });

  it("COURIER_ASSIGNED: the hold released first, then the courier cancelled", async () => {
    const t = setup();
    const d = await ready(t);
    await deliver(t, "delivery.assigned", d.draftId);
    const deliveryId = must(t.order(d.draftId).deliveryId);
    expect(t.order(d.draftId).status).toBe("COURIER_ASSIGNED");

    await sweepAt(t, confirmedAt(t, d.draftId) + HOLD_CANCEL_AFTER_MS);
    expect(t.order(d.draftId).settlements.map((s) => s.key)).toEqual([
      `${d.draftId}:hold-deadline`,
      `${d.draftId}:cancel-delivery`,
    ]);
    expect(t.calls(t.fakes.delivery, "cancel")).toEqual([
      { deliveryId, idempotencyKey: `${d.draftId}:cancel-delivery` },
    ]);
    expectWholeGiveBack(t, d.draftId);
    expectCancelledEvent(t, d.draftId, "delivery failed", d.totals.totalCents);
  });

  it("READY_FOR_PICKUP never collected (its unclaimed rule stuck): released whole, nothing charged for the items, the code gone", async () => {
    const t = setup();
    const d = await ready(t, { fulfilment: "pickup" });
    // As if the unclaimed rule kept failing: the order stays READY_FOR_PICKUP.
    live(t, d.draftId).readyAt = undefined;

    await sweepAt(t, confirmedAt(t, d.draftId) + HOLD_CANCEL_AFTER_MS - 1);
    expect(t.order(d.draftId).status).toBe("READY_FOR_PICKUP");
    await sweepAt(t, confirmedAt(t, d.draftId) + HOLD_CANCEL_AFTER_MS);
    expect(t.calls(t.fakes.wallet, "release")).toEqual([
      expect.objectContaining({ amountCents: d.totals.totalCents }),
    ]);
    expect(t.order(d.draftId).pickupCodeHash).toBeUndefined();
    expectWholeGiveBack(t, d.draftId);
    expectCancelledEvent(t, d.draftId, "not picked up in time", d.totals.totalCents);
  });

  it("an over-cap extra's open hold is released whole with the order's, and the vendor is not compensated", async () => {
    const t = setup();
    t.control.quotes = [800, 1500, 1500];
    const d = await ready(t);
    const oc = must(t.events("delivery.over_cap")[0]).data as {
      extraCents: number;
      extraSummaryHash: string;
    };
    await t.h.requestExtraConfirmation(
      { orderId: d.draftId, userId: USER, summaryHash: oc.extraSummaryHash, idempotencyKey: key() },
      meta(),
    );
    await t.deliver(authSecurityEvents["pin.verified"], {
      userId: USER,
      linkId: "00000000-0000-7000-8000-000000000077",
      approvalId: "BBBBBBBBBBBBBBBBBBBBBB",
      refType: "order",
      refId: d.draftId,
      amountCents: oc.extraCents,
      summaryHash: oc.extraSummaryHash,
    });
    const order = t.order(d.draftId);
    const extraHold = must(order.overCap?.extraHoldId);
    const deliveryId = must(order.deliveryId);

    await sweepAt(t, confirmedAt(t, d.draftId) + HOLD_CANCEL_AFTER_MS);
    expect(t.calls(t.fakes.wallet, "release")).toEqual([
      {
        holdId: must(order.holdId),
        amountCents: d.totals.totalCents,
        idempotencyKey: `${d.draftId}:hold-deadline`,
      },
      { holdId: extraHold, idempotencyKey: `${d.draftId}:release-extra` },
    ]);
    expect(t.calls(t.fakes.delivery, "cancel")).toEqual([
      { deliveryId, idempotencyKey: `${d.draftId}:cancel-delivery` },
    ]);
    expect(t.order(d.draftId).overCap?.closed).toBe(true);
    expectWholeGiveBack(t, d.draftId);
    expectCancelledEvent(t, d.draftId, "delivery failed", d.totals.totalCents + oc.extraCents);
  });

  it("a link-plan order: the whole payment given back as a refund, as any cancellation of a link order", async () => {
    const t = setup();
    t.control.card = undefined;
    const d = await draft(t);
    expect(d.paymentPlan).toEqual({ walletCents: 0, linkCents: d.totals.totalCents });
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
    await t.deliver(walletPaymentsEvents["hold.created"], {
      holdId: LINK_HOLD,
      userId: USER,
      refType: "order",
      refId: d.draftId,
      amountCents: d.totals.totalCents,
    });
    await t.h.accept({ ref: d.ref, actor: staff(), idempotencyKey: key() }, meta());

    await sweepAt(t, confirmedAt(t, d.draftId) + HOLD_CANCEL_AFTER_MS);
    expect(t.calls(t.fakes.wallet, "refund")).toEqual([
      {
        refType: "order",
        refId: d.draftId,
        amountCents: d.totals.totalCents,
        reasonKind: "auto_cancelled",
        reason: "not ready in time",
        idempotencyKey: `${d.draftId}:hold-deadline`,
      },
    ]);
    expect(t.calls(t.fakes.wallet, "release")).toEqual([]);
    expectWholeGiveBack(t, d.draftId);
    expectCancelledEvent(t, d.draftId, "not ready in time", d.totals.totalCents);
  });

  it("a PIN-plan order with points: the hold released whole, with no amount; the customer told the card's share", async () => {
    const t = setup();
    t.deps.pointsEnabled = true;
    const d = await confirmedWith(t, {
      savedCardId: "00000000-0000-7000-8000-0000000000c7",
      pointsUsed: 1,
    });
    await t.h.accept({ ref: d.ref, actor: staff(), idempotencyKey: key() }, meta());
    expect(t.order(d.draftId).pointsUsed).toBe(1);

    await sweepAt(t, confirmedAt(t, d.draftId) + HOLD_CANCEL_AFTER_MS);
    expect(t.calls(t.fakes.wallet, "release")).toEqual([
      { holdId: must(t.order(d.draftId).holdId), idempotencyKey: `${d.draftId}:hold-deadline` },
    ]);
    expectWholeGiveBack(t, d.draftId);
    // The card's share (D-159): the total less the point.
    expectCancelledEvent(t, d.draftId, "not ready in time", d.totals.totalCents - 100);
  });

  it("a sweep run again does nothing twice", async () => {
    const t = setup();
    const d = await ready(t);
    await sweepAt(t, confirmedAt(t, d.draftId) + HOLD_CANCEL_AFTER_MS);
    await t.h.runDue(SWEEP);
    t.advance(DAY);
    await t.h.runDue(SWEEP);
    expect(t.calls(t.fakes.wallet, "release")).toHaveLength(1);
    expect(t.calls(t.fakes.delivery, "cancel")).toHaveLength(1);
    expect(t.events("order.cancelled")).toHaveLength(1);
    expect(
      t.memory.state.statusEvents.filter((e) => e.refId === d.draftId && e.to === "CANCELLED"),
    ).toHaveLength(1);
    expectOpsTold(t, d.draftId);
  });

  it("a release answered CONFLICT (the authorisation lapsed anyway): still CANCELLED, the step refused and passed, the courier still cancelled, nothing loops", async () => {
    const t = setup();
    const d = await ready(t);
    t.fakes.wallet.failNext("release", { code: "CONFLICT" });

    await sweepAt(t, confirmedAt(t, d.draftId) + HOLD_CANCEL_AFTER_MS);
    const order = t.order(d.draftId);
    expect(order.status).toBe("CANCELLED");
    expect(order.settlements).toEqual([
      expect.objectContaining({
        key: `${d.draftId}:hold-deadline`,
        kind: "release",
        done: true,
        refused: true,
      }),
      expect.objectContaining({ key: `${d.draftId}:cancel-delivery`, done: true }),
    ]);
    expect(order.settlements[1]?.refused).toBeUndefined();
    expect(t.calls(t.fakes.delivery, "cancel")).toHaveLength(1);
    const refused = t.lines
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((l) => l["message"] === "settlement refused");
    expect(refused).toEqual([
      expect.objectContaining({ level: "error", orderId: d.draftId, code: "CONFLICT" }),
    ]);

    await t.h.runDue(SWEEP);
    t.advance(DAY);
    await t.h.runDue(SWEEP);
    expect(t.calls(t.fakes.wallet, "release")).toHaveLength(1);
    expect(t.events("order.cancelled")).toHaveLength(1);
    expect(t.order(d.draftId).status).toBe("CANCELLED");
  });

  it("COMPLETED and CANCELLED orders are untouched, even with a wallet step still pending", async () => {
    // COMPLETED by link, its capture waiting for the link's hold (hold.created not yet arrived).
    const t = setup();
    t.control.card = undefined;
    const c = await draft(t);
    await t.h.requestConfirmation(
      { draftId: c.draftId, summaryHash: c.summaryHash, idempotencyKey: key() },
      meta(),
    );
    await t.deliver(walletPaymentsEvents["payment.succeeded"], {
      userId: USER,
      refType: "order",
      refId: c.draftId,
      amountCents: c.totals.totalCents,
      method: "link",
    });
    await t.h.accept({ ref: c.ref, actor: staff(), idempotencyKey: key() }, meta());
    await t.h.markReady({ ref: c.ref, actor: staff(), idempotencyKey: key() }, meta());
    await deliver(t, "delivery.delivered", c.draftId);
    expect(t.order(c.draftId).status).toBe("COMPLETED");
    expect(t.order(c.draftId).settlements.some((s) => s.done !== true)).toBe(true);

    // CANCELLED by staff after accept, its kept part's capture failing for now.
    const u = setup();
    const x = await preparing(u);
    u.fakes.wallet.failNext("capture", { code: "UNAVAILABLE" });
    u.fakes.wallet.failNext("capture", { code: "UNAVAILABLE" });
    await u.h.cancel(
      {
        refId: x.draftId,
        by: "staff",
        reason: "store closed",
        confirm: true,
        idempotencyKey: key(),
      },
      meta(),
    );
    expect(u.order(x.draftId).status).toBe("CANCELLED");
    expect(u.order(x.draftId).settlements.some((s) => s.done !== true)).toBe(true);
    const releases = u.calls(u.fakes.wallet, "release").length;

    for (const [s, id] of [
      [t, c.draftId],
      [u, x.draftId],
    ] as const) {
      await sweepAt(s, confirmedAt(s, id) + HOLD_CANCEL_AFTER_MS + DAY);
    }
    expect(t.order(c.draftId).status).toBe("COMPLETED");
    expect(t.calls(t.fakes.wallet, "refund")).toEqual([]);
    expect(t.calls(t.fakes.wallet, "release")).toEqual([]);
    expect(t.events("order.cancelled")).toEqual([]);
    expect(u.order(x.draftId).status).toBe("CANCELLED");
    expect(u.calls(u.fakes.wallet, "release")).toHaveLength(releases);
    expect(u.events("order.cancelled")).toHaveLength(1);
    expect(u.order(x.draftId).settlements.some((s) => s.key.endsWith(":hold-deadline"))).toBe(
      false,
    );
    expect(deadlineLogs(t, "hold_deadline_cancelled")).toEqual([]);
    expect(deadlineLogs(u, "hold_deadline_cancelled")).toEqual([]);
  });

  it("past pickup (PICKED_UP): not cancellable (§12), nothing moved, ops told each sweep from the deadline", async () => {
    const t = setup();
    const d = await ready(t);
    await deliver(t, "delivery.picked_up", d.draftId);
    expect(t.order(d.draftId).status).toBe("PICKED_UP");
    const confirmed = confirmedAt(t, d.draftId);

    await sweepAt(t, confirmed + HOLD_CANCEL_AFTER_MS - 1);
    expect(deadlineLogs(t, "hold_deadline_not_cancellable")).toEqual([]);
    await sweepAt(t, confirmed + HOLD_CANCEL_AFTER_MS);
    expect(t.order(d.draftId).status).toBe("PICKED_UP");
    expect(t.calls(t.fakes.wallet, "release")).toEqual([]);
    expect(t.calls(t.fakes.delivery, "cancel")).toEqual([]);
    expect(t.events("order.cancelled")).toEqual([]);
    expect(deadlineLogs(t, "hold_deadline_not_cancellable")).toEqual([
      expect.objectContaining({ level: "error", orderId: d.draftId }),
    ]);
  });

  it("an order with no CONFIRMED status event (never expected) is measured from its draft's creation, which is earlier", async () => {
    const t = setup();
    const d = await confirmedLater(t);
    acceptTimeoutStuck(t, d.draftId);
    const created = t.order(d.draftId).createdAt.getTime();
    expect(confirmedAt(t, d.draftId) - created).toBe(10 * MINUTE);
    const state = t.memory.state;
    state.statusEvents = state.statusEvents.filter(
      (e) => !(e.refId === d.draftId && e.to === "CONFIRMED"),
    );
    await sweepAt(t, created + HOLD_CANCEL_AFTER_MS - 1);
    expect(t.order(d.draftId).status).toBe("CONFIRMED");
    await sweepAt(t, created + HOLD_CANCEL_AFTER_MS);
    expect(t.order(d.draftId).status).toBe("CANCELLED");
  });

  it("a booking paid by link is never cancelled by this rule (D-152's 5-day rule; BookingWorkflow captures)", async () => {
    const t = setup();
    const b = await bookingDraft(t);
    await t.h.requestBookingConfirmation(
      { draftId: b.draftId, summaryHash: b.summaryHash, idempotencyKey: key() },
      meta(),
    );
    await t.deliver(walletPaymentsEvents["payment.succeeded"], {
      userId: USER,
      refType: "booking",
      refId: b.draftId,
      amountCents: b.totals.totalCents,
      method: "link",
    });
    const booking = () => must(t.memory.state.bookings.find((x) => x.id === b.draftId));
    expect(booking().status).toBe("BOOKED");

    await sweepAt(t, t.now() + HOLD_CANCEL_AFTER_MS + DAY);
    expect(booking().status).toBe("BOOKED");
    expect(t.calls(t.fakes.wallet, "release")).toEqual([]);
    expect(t.calls(t.fakes.wallet, "refund")).toEqual([]);
    expect(t.events("booking.cancelled")).toEqual([]);
    expect(deadlineLogs(t, "hold_deadline_cancelled")).toEqual([]);
  });
});
