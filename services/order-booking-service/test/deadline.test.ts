import {
  authSecurityEvents,
  deliveryServiceEvents,
  walletPaymentsEvents,
} from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import { bookCourier } from "../src/courier";
import { HOLD_CANCEL_AFTER_MS } from "../src/deadline";
import type { Store } from "../src/store";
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
  VENDOR,
} from "./helpers";
import type { T } from "./helpers";

/**
 * The hold deadline (D-165; the owner, 2026-12-08: option C, then "By fault"): Stripe cancels an
 * uncaptured card authorisation about 7 days after it is made, so an order still holding one for
 * its own part is ended by the system 6 days after it became CONFIRMED, by fault: the store never
 * made it ready, the customer gets everything back and the store nothing; the store made it ready
 * and the delivery failed, the customer gets everything back and Hey Dovo pays the store for the
 * items as the over-cap cancel does; the customer never collected it, the existing "not collected"
 * rule (UNCLAIMED: the items charged, the rest given back). Past pickup, and a closed order with a
 * charge still to take, ops are told once an hour. Bookings are left alone.
 */

const SWEEP = "00000000-0000-7000-8000-000000000099";
const LINK_HOLD = "00000000-0000-7000-8000-00000000aa01";
const CARD = "00000000-0000-7000-8000-0000000000c7";
const DAY = 24 * 60 * MINUTE;
const HOUR = 60 * MINUTE;

/** The default delivery draft: items 1997, item tax 24, courier 800 (+96), service 250 (+30). */
const DELIVERY_TOTAL = 3_197;
/** The same as pickup: no courier. */
const PICKUP_TOTAL = 2_301;
/** At 5% (500 bps) commission: 1997 − 100, as the over-cap cancel pays (src/money.ts). */
const COMPENSATION = 1_897;
/** A pickup not collected keeps the items and their tax (1997 + 24): the fees come back. */
const UNCLAIMED_BACK = PICKUP_TOTAL - 2_021;

const confirmedAt = (t: T, orderId: string): number =>
  must(
    t.memory.state.statusEvents.find(
      (e) => e.refType === "order" && e.refId === orderId && e.to === "CONFIRMED",
    ),
  ).at.getTime();

const deadlineOf = (t: T, orderId: string) => confirmedAt(t, orderId) + HOLD_CANCEL_AFTER_MS;

/** The sweep run at exactly `ms`. */
async function sweepAt(t: T, ms: number) {
  t.advance(ms - t.now());
  await t.h.runDue(SWEEP);
}

const live = (t: T, orderId: string) => must(t.memory.state.orders.find((o) => o.id === orderId));

const logs = (t: T) => t.lines.map((l) => JSON.parse(l) as Record<string, unknown>);
const coded = (t: T, code: string) => logs(t).filter((l) => l["code"] === code);
const sweepFailures = (t: T) => logs(t).filter((l) => l["message"] === "sweep step failed");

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

/** As if the unclaimed timeout kept failing: the order stays READY_FOR_PICKUP. */
const unclaimedTimeoutStuck = (t: T, orderId: string) => {
  live(t, orderId).readyAt = undefined;
};

/** A link-paid order, its link's hold not reported yet (`hold.created`), so a capture waits. */
async function byLink(t: T, fulfilment: "delivery" | "pickup" = "delivery") {
  t.control.card = undefined;
  const d = await draft(t, { fulfilment });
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
  return d;
}

const accept = (t: T, ref: string) =>
  t.h.accept({ ref, actor: staff(), idempotencyKey: key("accept") }, meta());
const markReady = (t: T, ref: string) =>
  t.h.markReady({ ref, actor: staff(), idempotencyKey: key("ready") }, meta());

/** READY with its courier booking pending: no store phone, so delivery-service books nothing. */
async function readyCourierPending(t: T) {
  const d = await preparing(t);
  const contact = t.control.storeContact;
  t.control.storeContact = undefined;
  await markReady(t, d.ref);
  expect(t.order(d.draftId)).toMatchObject({ status: "READY", courierPending: true });
  // The quote the booking was asked for stays on the order (src/courier.ts `book`).
  expect(t.order(d.draftId).bookingQuoteId).toBeDefined();
  expect(t.order(d.draftId).deliveryId).toBeUndefined();
  return { ...d, contact: must(contact) };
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

/** One error line, with the code and the order id only. */
function expectOpsTold(t: T, orderId: string, code: string) {
  const lines = coded(t, code);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatchObject({ level: "error", orderId, message: "hold deadline" });
  expect(Object.keys(must(lines[0])).sort()).toEqual(
    ["code", "correlationId", "level", "message", "orderId", "service", "time"].sort(),
  );
}

/** The wallet's compensation, once, under the over-cap cancel's key (src/courier.ts). */
const compensated = (t: T, orderId: string) => [
  {
    refType: "order",
    refId: orderId,
    vendorId: VENDOR,
    amountCents: COMPENSATION,
    reasonKind: "over_cap_cancel",
    idempotencyKey: `${orderId}:compensate`,
  },
];

/** The last status change of the order. */
const lastStatus = (t: T, orderId: string) =>
  t.memory.state.statusEvents.filter((e) => e.refId === orderId).at(-1);

/** A second sweep, and one a day later, change nothing more. */
async function expectNothingTwice(t: T, orderId: string) {
  const counts = () => ({
    release: t.calls(t.fakes.wallet, "release").length,
    refund: t.calls(t.fakes.wallet, "refund").length,
    capture: t.calls(t.fakes.wallet, "capture").length,
    compensate: t.calls(t.fakes.wallet, "compensateVendor").length,
    courier: t.calls(t.fakes.delivery, "cancel").length,
    events: t.memory.state.events.length,
    statuses: t.memory.state.statusEvents.filter((e) => e.refId === orderId).length,
    settlements: t.order(orderId).settlements.length,
  });
  const before = counts();
  await t.h.runDue(SWEEP);
  t.advance(DAY);
  await t.h.runDue(SWEEP);
  expect(counts()).toEqual(before);
}

describe("the hold deadline (D-165)", () => {
  it("is 6 days: a day before Stripe's 7", () => {
    expect(HOLD_CANCEL_AFTER_MS).toBe(6 * 24 * 60 * 60 * 1000);
  });
});

describe("the store never made it ready: everything back, nothing to the store", () => {
  it("CONFIRMED (its accept timeout stuck): untouched 1 ms before 6 days after CONFIRMED; at 6 days CANCELLED, the hold released whole", async () => {
    const t = setup();
    const d = await confirmedLater(t);
    acceptTimeoutStuck(t, d.draftId);
    const holdId = must(t.order(d.draftId).holdId);

    await sweepAt(t, deadlineOf(t, d.draftId) - 1);
    expect(t.order(d.draftId).status).toBe("CONFIRMED");
    expect(t.calls(t.fakes.wallet, "release")).toEqual([]);
    expect(t.events("order.cancelled")).toEqual([]);

    await sweepAt(t, deadlineOf(t, d.draftId));
    expect(t.order(d.draftId).status).toBe("CANCELLED");
    expect(t.calls(t.fakes.wallet, "release")).toEqual([
      { holdId, amountCents: DELIVERY_TOTAL, idempotencyKey: `${d.draftId}:hold-deadline` },
    ]);
    expect(t.calls(t.fakes.wallet, "capture")).toEqual([]);
    expect(t.calls(t.fakes.wallet, "compensateVendor")).toEqual([]);
    expectCancelledEvent(t, d.draftId, "not accepted in time", DELIVERY_TOTAL);
    expect(lastStatus(t, d.draftId)).toMatchObject({
      from: "CONFIRMED",
      to: "CANCELLED",
      actorKind: "system",
      reason: "hold_deadline",
    });
    expectOpsTold(t, d.draftId, "hold_deadline_cancelled");
    await expectNothingTwice(t, d.draftId);
  });

  it("accepted, never marked ready (PREPARING): the whole hold released, nothing kept or paid for the prepared items", async () => {
    const t = setup();
    const d = await preparing(t);
    await sweepAt(t, deadlineOf(t, d.draftId) - 1);
    expect(t.order(d.draftId).status).toBe("PREPARING");
    expect(t.calls(t.fakes.wallet, "release")).toEqual([]);

    await sweepAt(t, deadlineOf(t, d.draftId));
    expect(t.order(d.draftId).status).toBe("CANCELLED");
    expect(t.calls(t.fakes.wallet, "release")).toEqual([
      expect.objectContaining({ amountCents: DELIVERY_TOTAL }),
    ]);
    expect(t.calls(t.fakes.wallet, "capture")).toEqual([]);
    expect(t.calls(t.fakes.wallet, "compensateVendor")).toEqual([]);
    // agent-orchestrator texts it as the template reason `not_ready` (D-165).
    expectCancelledEvent(t, d.draftId, "not ready in time", DELIVERY_TOTAL);
    expectOpsTold(t, d.draftId, "hold_deadline_cancelled");
    await expectNothingTwice(t, d.draftId);
  });

  it("with points: the hold released whole, with no amount; the customer told the card's share", async () => {
    const t = setup();
    t.deps.pointsEnabled = true;
    const d = await confirmedWith(t, { savedCardId: CARD, pointsUsed: 1 });
    await accept(t, d.ref);
    await sweepAt(t, deadlineOf(t, d.draftId));
    expect(t.calls(t.fakes.wallet, "release")).toEqual([
      { holdId: must(t.order(d.draftId).holdId), idempotencyKey: `${d.draftId}:hold-deadline` },
    ]);
    expect(t.calls(t.fakes.wallet, "compensateVendor")).toEqual([]);
    expectCancelledEvent(t, d.draftId, "not ready in time", DELIVERY_TOTAL - 100);
  });

  it("paid by link: the whole payment given back as a refund, as any cancellation of a link order", async () => {
    const t = setup();
    const d = await byLink(t);
    await t.deliver(walletPaymentsEvents["hold.created"], {
      holdId: LINK_HOLD,
      userId: USER,
      refType: "order",
      refId: d.draftId,
      amountCents: d.totals.totalCents,
    });
    await accept(t, d.ref);
    await sweepAt(t, deadlineOf(t, d.draftId));
    expect(t.calls(t.fakes.wallet, "refund")).toEqual([
      {
        refType: "order",
        refId: d.draftId,
        amountCents: DELIVERY_TOTAL,
        reasonKind: "auto_cancelled",
        reason: "not ready in time",
        idempotencyKey: `${d.draftId}:hold-deadline`,
      },
    ]);
    expect(t.calls(t.fakes.wallet, "release")).toEqual([]);
    expect(t.calls(t.fakes.wallet, "compensateVendor")).toEqual([]);
    expect(t.order(d.draftId).status).toBe("CANCELLED");
  });
});

describe("the store made it ready, the delivery failed: everything back, Hey Dovo pays the store for the items", () => {
  it("READY with its courier pending: untouched 1 ms before; at 6 days asked once more under the same key, then cancelled, the store compensated once", async () => {
    const t = setup();
    const d = await readyCourierPending(t);
    const quoteId = must(t.order(d.draftId).bookingQuoteId);
    expect(t.order(d.draftId).commissionBps).toBe(500);

    await sweepAt(t, deadlineOf(t, d.draftId) - 1);
    expect(t.order(d.draftId)).toMatchObject({ status: "READY", courierPending: true });
    const asked = t.calls(t.fakes.delivery, "book").length;

    await sweepAt(t, deadlineOf(t, d.draftId));
    // The booking asked once more under its own key (it still books nothing: no store phone).
    const books = t.calls(t.fakes.delivery, "book");
    const after = books.length;
    expect(after).toBeGreaterThan(asked);
    expect(new Set(books.map((b) => b["idempotencyKey"]))).toEqual(
      new Set([`${d.draftId}:book:${quoteId}`]),
    );
    expectOpsTold(t, d.draftId, "hold_deadline_courier_unknown");
    const order = t.order(d.draftId);
    expect(order.status).toBe("CANCELLED");
    expect(order.courierPending).toBe(false);
    expect(order.bookingQuoteId).toBeUndefined();
    expect(order.settlements.map((s) => s.key)).toEqual([
      `${d.draftId}:hold-deadline`,
      `${d.draftId}:compensate`,
    ]);
    expect(t.calls(t.fakes.wallet, "release")).toEqual([
      expect.objectContaining({ amountCents: DELIVERY_TOTAL }),
    ]);
    expect(t.calls(t.fakes.wallet, "compensateVendor")).toEqual(compensated(t, d.draftId));
    expect(t.calls(t.fakes.wallet, "capture")).toEqual([]);
    expect(t.calls(t.fakes.delivery, "cancel")).toEqual([]);
    expectCancelledEvent(t, d.draftId, "delivery failed", DELIVERY_TOTAL);
    expectOpsTold(t, d.draftId, "hold_deadline_cancelled");
    await expectNothingTwice(t, d.draftId);
    expect(t.calls(t.fakes.delivery, "book")).toHaveLength(after);
  });

  it("READY with a booking asked and never recorded (refused, or its answer lost): resolved under its key at the deadline, then that courier cancelled with the order", async () => {
    const t = setup();
    const d = await readyCourierPending(t);
    const quoteId = must(t.order(d.draftId).bookingQuoteId);
    await sweepAt(t, deadlineOf(t, d.draftId) - 1);
    // delivery-service answers again: the same key books (or finds) the one courier.
    t.control.storeContact = d.contact;

    await sweepAt(t, deadlineOf(t, d.draftId));
    const booked = t.calls(t.fakes.delivery, "book").at(-1);
    expect(booked).toMatchObject({ idempotencyKey: `${d.draftId}:book:${quoteId}` });
    const order = t.order(d.draftId);
    const deliveryId = must(order.deliveryId);
    expect(order.status).toBe("CANCELLED");
    expect(order.settlements.map((s) => s.key)).toEqual([
      `${d.draftId}:hold-deadline`,
      `${d.draftId}:compensate`,
      `${d.draftId}:cancel-delivery`,
    ]);
    expect(t.calls(t.fakes.delivery, "cancel")).toEqual([
      { deliveryId, idempotencyKey: `${d.draftId}:cancel-delivery` },
    ]);
    expect(coded(t, "hold_deadline_courier_unknown")).toEqual([]);
    expect(t.calls(t.fakes.wallet, "compensateVendor")).toEqual(compensated(t, d.draftId));
  });

  it("COURIER_ASSIGNED: released, the store compensated, then the courier cancelled last", async () => {
    const t = setup();
    const d = await ready(t);
    await deliver(t, "delivery.assigned", d.draftId);
    const deliveryId = must(t.order(d.draftId).deliveryId);
    expect(t.order(d.draftId).status).toBe("COURIER_ASSIGNED");

    await sweepAt(t, deadlineOf(t, d.draftId) - 1);
    expect(t.order(d.draftId).status).toBe("COURIER_ASSIGNED");
    await sweepAt(t, deadlineOf(t, d.draftId));
    expect(t.order(d.draftId).settlements.map((s) => s.key)).toEqual([
      `${d.draftId}:hold-deadline`,
      `${d.draftId}:compensate`,
      `${d.draftId}:cancel-delivery`,
    ]);
    expect(t.calls(t.fakes.wallet, "release")).toEqual([
      expect.objectContaining({ amountCents: DELIVERY_TOTAL }),
    ]);
    expect(t.calls(t.fakes.wallet, "compensateVendor")).toEqual(compensated(t, d.draftId));
    expect(t.calls(t.fakes.delivery, "cancel")).toEqual([
      { deliveryId, idempotencyKey: `${d.draftId}:cancel-delivery` },
    ]);
    expectCancelledEvent(t, d.draftId, "delivery failed", DELIVERY_TOTAL);
    expectOpsTold(t, d.draftId, "hold_deadline_cancelled");
    await expectNothingTwice(t, d.draftId);
  });

  it("an over-cap extra's hold goes back whole with the order's; the store compensated once", async () => {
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

    await sweepAt(t, deadlineOf(t, d.draftId));
    expect(t.calls(t.fakes.wallet, "release")).toEqual([
      {
        holdId: must(order.holdId),
        amountCents: DELIVERY_TOTAL,
        idempotencyKey: `${d.draftId}:hold-deadline`,
      },
      { holdId: extraHold, idempotencyKey: `${d.draftId}:release-extra` },
    ]);
    expect(t.calls(t.fakes.wallet, "compensateVendor")).toEqual(compensated(t, d.draftId));
    expect(t.calls(t.fakes.delivery, "cancel")).toEqual([
      { deliveryId, idempotencyKey: `${d.draftId}:cancel-delivery` },
    ]);
    expect(t.order(d.draftId).overCap?.closed).toBe(true);
    expectCancelledEvent(t, d.draftId, "delivery failed", DELIVERY_TOTAL + oc.extraCents);
    await expectNothingTwice(t, d.draftId);
  });

  it("with points: the hold released whole with no amount, the store compensated in full, the customer told the card's share", async () => {
    const t = setup();
    t.deps.pointsEnabled = true;
    const d = await confirmedWith(t, { savedCardId: CARD, pointsUsed: 1 });
    await accept(t, d.ref);
    await markReady(t, d.ref);
    expect(t.order(d.draftId).deliveryId).toBeDefined();

    await sweepAt(t, deadlineOf(t, d.draftId));
    expect(t.calls(t.fakes.wallet, "release")).toEqual([
      { holdId: must(t.order(d.draftId).holdId), idempotencyKey: `${d.draftId}:hold-deadline` },
    ]);
    expect(t.calls(t.fakes.wallet, "compensateVendor")).toEqual(compensated(t, d.draftId));
    expectCancelledEvent(t, d.draftId, "delivery failed", DELIVERY_TOTAL - 100);
  });
});

describe("the customer never collected it: the existing not-collected rule (UNCLAIMED, decision 11)", () => {
  it("READY_FOR_PICKUP (its unclaimed timeout stuck): untouched 1 ms before; at 6 days UNCLAIMED, the items charged, the rest given back, nothing to compensate", async () => {
    const t = setup();
    const d = await ready(t, { fulfilment: "pickup" });
    unclaimedTimeoutStuck(t, d.draftId);
    const holdId = must(t.order(d.draftId).holdId);

    await sweepAt(t, deadlineOf(t, d.draftId) - 1);
    expect(t.order(d.draftId).status).toBe("READY_FOR_PICKUP");
    await sweepAt(t, deadlineOf(t, d.draftId));
    const order = t.order(d.draftId);
    expect(order.status).toBe("UNCLAIMED");
    expect(order.pickupCodeHash).toBeUndefined();
    expect(t.calls(t.fakes.wallet, "release")).toEqual([
      { holdId, amountCents: UNCLAIMED_BACK, idempotencyKey: `${d.draftId}:cancel` },
    ]);
    expect(t.calls(t.fakes.wallet, "capture")).toEqual([
      {
        holdId,
        splits: expect.objectContaining({
          itemsSubtotalCents: 1_997,
          vendorCollectedTaxCents: 24,
          serviceFeeCents: 0,
          deliveryFeeShownCents: 0,
        }) as unknown,
        idempotencyKey: `${d.draftId}:capture-kept`,
      },
    ]);
    expect(t.calls(t.fakes.wallet, "compensateVendor")).toEqual([]);
    expectCancelledEvent(t, d.draftId, "not picked up in time", UNCLAIMED_BACK);
    expect(lastStatus(t, d.draftId)).toMatchObject({ to: "UNCLAIMED", actorKind: "system" });
    expectOpsTold(t, d.draftId, "hold_deadline_unclaimed");
    await expectNothingTwice(t, d.draftId);
  });

  it("with points: the card's share of the fees given back (D-159), the items charged", async () => {
    const t = setup();
    t.deps.pointsEnabled = true;
    const d = await confirmedWith(
      t,
      { savedCardId: CARD, pointsUsed: 1 },
      { fulfilment: "pickup" },
    );
    await accept(t, d.ref);
    await markReady(t, d.ref);
    unclaimedTimeoutStuck(t, d.draftId);

    await sweepAt(t, deadlineOf(t, d.draftId));
    // 280 × (2301 − 100) / 2301, rounded down.
    const share = Math.floor((UNCLAIMED_BACK * (PICKUP_TOTAL - 100)) / PICKUP_TOTAL);
    expect(share).toBe(267);
    expect(t.calls(t.fakes.wallet, "release")).toEqual([
      expect.objectContaining({ amountCents: share, idempotencyKey: `${d.draftId}:cancel` }),
    ]);
    expect(t.calls(t.fakes.wallet, "capture")).toHaveLength(1);
    expect(t.calls(t.fakes.wallet, "compensateVendor")).toEqual([]);
    expectCancelledEvent(t, d.draftId, "not picked up in time", share);
  });
});

describe("a step at the deadline that fails", () => {
  it("a release answered CONFLICT (the authorisation lapsed anyway): CANCELLED, the step refused and passed, the store and courier still dealt with, nothing loops", async () => {
    const t = setup();
    const d = await ready(t);
    t.fakes.wallet.failNext("release", { code: "CONFLICT" });

    await sweepAt(t, deadlineOf(t, d.draftId));
    const order = t.order(d.draftId);
    expect(order.status).toBe("CANCELLED");
    expect(order.settlements).toEqual([
      // Not done until staff are told, at the next sweep.
      expect.objectContaining({ key: `${d.draftId}:hold-deadline`, refused: true }),
      expect.objectContaining({ key: `${d.draftId}:compensate`, done: true }),
      expect.objectContaining({ key: `${d.draftId}:cancel-delivery`, done: true }),
    ]);
    expect(order.settlements.slice(1).every((s) => s.refused === undefined)).toBe(true);
    expect(logs(t).filter((l) => l["message"] === "settlement refused")).toEqual([
      expect.objectContaining({ level: "error", orderId: d.draftId, code: "CONFLICT" }),
    ]);
    await expectNothingTwice(t, d.draftId);
    expect(t.calls(t.fakes.wallet, "release")).toHaveLength(1);
    expect(t.order(d.draftId).settlements.every((s) => s.done === true)).toBe(true);
    expect(t.alerts.map((a) => a.record["kind"])).toEqual(["settlement_refused"]);
  });

  it("a cancellation that fails is logged at error each time it is tried, and goes through once it can", async () => {
    const t = setup();
    const d = await preparing(t);
    // The database refuses the next write (the cancellation's own transaction), once.
    const inner = t.deps.store;
    let failNextWrite = false;
    (t.deps as { store: Store }).store = {
      tx: (actor, work, access) => {
        if (access === "write" && failNextWrite) {
          failNextWrite = false;
          return Promise.reject(new Error("database unreachable"));
        }
        return inner.tx(actor, work, access);
      },
    };
    t.advance(deadlineOf(t, d.draftId) - t.now());
    failNextWrite = true;
    await t.h.runDue(SWEEP);
    expect(t.order(d.draftId).status).toBe("PREPARING");
    expectOpsTold(t, d.draftId, "hold_deadline_failed");
    expect(sweepFailures(t)).toEqual([]);

    await t.h.runDue(SWEEP);
    expect(t.order(d.draftId).status).toBe("CANCELLED");
    expect(coded(t, "hold_deadline_failed")).toHaveLength(1);
  });
});

/**
 * Moves the order between the sweep's read of it and its lock: right after the sweep reads the
 * order's status events (when it measures its deadline), as another caller acting at that moment.
 */
function actBetweenReadAndLock(t: T, orderId: string, act: () => Promise<unknown>) {
  const inner = t.deps.store;
  let armed = true;
  (t.deps as { store: Store }).store = {
    tx: async (actor, work, access) => {
      const seen = { read: false };
      const out = await inner.tx(
        actor,
        (tx) =>
          work({
            ...tx,
            statusEvents: (refType, refId) => {
              if (refId === orderId) seen.read = true;
              return tx.statusEvents(refType, refId);
            },
          }),
        access,
      );
      if (armed && seen.read) {
        armed = false;
        await act();
      }
      return out;
    },
  };
}

describe("an order that moved on between the sweep's read and its lock is left alone", () => {
  it("delivered meanwhile (COMPLETED): nothing given back or paid, nothing failed", async () => {
    const t = setup();
    const d = await ready(t);
    t.advance(deadlineOf(t, d.draftId) - t.now());
    actBetweenReadAndLock(t, d.draftId, () => deliver(t, "delivery.delivered", d.draftId));
    await t.h.runDue(SWEEP);
    const order = t.order(d.draftId);
    expect(order.status).toBe("COMPLETED");
    expect(order.settlements.map((s) => s.key)).toEqual([`${d.draftId}:capture`]);
    expect(t.calls(t.fakes.wallet, "release")).toEqual([]);
    expect(t.calls(t.fakes.wallet, "compensateVendor")).toEqual([]);
    expect(t.events("order.cancelled")).toEqual([]);
    expect(coded(t, "hold_deadline_failed")).toEqual([]);
    expect(coded(t, "hold_deadline_cancelled")).toEqual([]);
    expect(sweepFailures(t)).toEqual([]);
  });

  it("cancelled by staff meanwhile: the staff's cancellation stands, nothing added", async () => {
    const t = setup();
    const d = await preparing(t);
    t.advance(deadlineOf(t, d.draftId) - t.now());
    actBetweenReadAndLock(t, d.draftId, () =>
      t.h.cancel(
        {
          refId: d.draftId,
          by: "staff",
          reason: "store closed",
          confirm: true,
          idempotencyKey: key(),
        },
        meta(),
      ),
    );
    await t.h.runDue(SWEEP);
    const order = t.order(d.draftId);
    expect(order.status).toBe("CANCELLED");
    expect(order.settlements.map((s) => s.key)).toEqual([
      `${d.draftId}:cancel`,
      `${d.draftId}:capture-kept`,
    ]);
    expect(t.events("order.cancelled")).toHaveLength(1);
    expect(coded(t, "hold_deadline_failed")).toEqual([]);
    expect(coded(t, "hold_deadline_cancelled")).toEqual([]);
    expect(sweepFailures(t)).toEqual([]);
  });
});

describe("a booking still in flight elsewhere when the deadline resolves it", () => {
  it("its courier is cancelled once: the late answer adds no second cancel step", async () => {
    const t = setup();
    const d = await readyCourierPending(t);
    await sweepAt(t, deadlineOf(t, d.draftId) - 1);
    t.control.storeContact = d.contact;
    // Another process's booking of the same quote, answered by delivery-service but held on its
    // way back until after the deadline has cancelled the order.
    const client = t.deps.clients.delivery as unknown as {
      book: (input: unknown, meta: unknown) => Promise<unknown>;
    };
    const original = client.book.bind(client);
    let reached!: () => void;
    const atBook = new Promise<void>((resolve) => {
      reached = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let first = true;
    client.book = async (input, m) => {
      if (!first) return original(input, m);
      first = false;
      const out = await original(input, m);
      reached();
      await gate;
      return out;
    };
    const inFlight = bookCourier(t.deps, d.draftId, "00000000-0000-7000-8000-0000000000aa");
    await atBook;

    await sweepAt(t, deadlineOf(t, d.draftId));
    expect(t.order(d.draftId).status).toBe("CANCELLED");
    release();
    await inFlight;
    await t.h.runDue(SWEEP);

    const keys = t.order(d.draftId).settlements.map((s) => s.key);
    expect(keys).toEqual([
      `${d.draftId}:hold-deadline`,
      `${d.draftId}:compensate`,
      `${d.draftId}:cancel-delivery`,
    ]);
    expect(t.order(d.draftId).settlements.every((s) => s.done === true)).toBe(true);
    expect(t.calls(t.fakes.delivery, "cancel")).toHaveLength(1);
  });
});

describe("holding an authorisation it cannot end: ops told once an hour from the deadline", () => {
  /** Sweeps at the deadline −1 ms, at it, a minute on, 59 minutes on and an hour on. */
  async function hourly(t: T, orderId: string) {
    const deadline = deadlineOf(t, orderId);
    const told = () => coded(t, "hold_deadline_not_cancellable").length;
    await sweepAt(t, deadline - 1);
    expect(told()).toBe(0);
    await sweepAt(t, deadline);
    expect(told()).toBe(1);
    await sweepAt(t, deadline + MINUTE);
    await sweepAt(t, deadline + 59 * MINUTE);
    expect(told()).toBe(1);
    await sweepAt(t, deadline + HOUR);
    expect(told()).toBe(2);
    expect(coded(t, "hold_deadline_not_cancellable")).toEqual([
      expect.objectContaining({ level: "error", orderId }),
      expect.objectContaining({ level: "error", orderId }),
    ]);
  }

  it("past pickup (PICKED_UP): not cancellable (§12), nothing moved", async () => {
    const t = setup();
    const d = await ready(t);
    await deliver(t, "delivery.picked_up", d.draftId);
    await hourly(t, d.draftId);
    expect(t.order(d.draftId).status).toBe("PICKED_UP");
    expect(t.calls(t.fakes.wallet, "release")).toEqual([]);
    expect(t.calls(t.fakes.delivery, "cancel")).toEqual([]);
    expect(t.events("order.cancelled")).toEqual([]);
  });

  it("COMPLETED with its charge still waiting (the link's hold never reported)", async () => {
    const t = setup();
    const d = await byLink(t);
    await accept(t, d.ref);
    await markReady(t, d.ref);
    await deliver(t, "delivery.delivered", d.draftId);
    expect(t.order(d.draftId).status).toBe("COMPLETED");
    await hourly(t, d.draftId);
    expect(t.order(d.draftId).status).toBe("COMPLETED");
  });

  it("CANCELLED after acceptance with its kept part's charge still waiting", async () => {
    const t = setup();
    const d = await byLink(t);
    await accept(t, d.ref);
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
    expect(t.order(d.draftId).settlements.find((s) => s.kind === "capture")?.done).not.toBe(true);
    await hourly(t, d.draftId);
  });

  it("UNCLAIMED with its kept part's charge still waiting", async () => {
    const t = setup();
    const d = await byLink(t, "pickup");
    await accept(t, d.ref);
    await markReady(t, d.ref);
    t.advance(121 * MINUTE);
    await t.h.runDue(SWEEP);
    expect(t.order(d.draftId).status).toBe("UNCLAIMED");
    await hourly(t, d.draftId);
  });

  it("a charge refused for good is not one still to take, even while staff cannot be told of it", async () => {
    const t = setup();
    t.control.fails.capture = "CONFLICT";
    t.control.kvFails = true;
    const d = await ready(t, { fulfilment: "pickup" });
    t.advance(121 * MINUTE);
    await t.h.runDue(SWEEP);
    expect(t.order(d.draftId).status).toBe("UNCLAIMED");
    const charge = () => must(t.order(d.draftId).settlements.find((s) => s.kind === "capture"));
    expect(charge().refused).toBe(true);
    await sweepAt(t, deadlineOf(t, d.draftId));
    await sweepAt(t, deadlineOf(t, d.draftId) + HOUR);
    expect(charge().done).toBeUndefined();
    expect(coded(t, "hold_deadline_not_cancellable")).toEqual([]);
  });

  it("a closed order whose only step left is a release is not reported: a lapse gives that money back anyway", async () => {
    const t = setup();
    const d = await confirmedLater(t);
    for (let i = 0; i < 12; i++) t.fakes.wallet.failNext("release", { code: "UNAVAILABLE" });
    await t.h.cancel(
      {
        refId: d.draftId,
        by: "user",
        reason: "changed my mind",
        confirm: true,
        idempotencyKey: key(),
      },
      meta(),
    );
    await sweepAt(t, deadlineOf(t, d.draftId));
    await sweepAt(t, deadlineOf(t, d.draftId) + HOUR);
    expect(t.order(d.draftId).settlements.some((s) => s.done !== true)).toBe(true);
    expect(coded(t, "hold_deadline_not_cancellable")).toEqual([]);
  });
});

describe("what the rule never touches", () => {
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

  it("a booking is ended by its own rule (src/bookings.ts, D-173), never by an order's route", async () => {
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

    // Its slot ends within 5 days of its link: an authorisation (D-152), ended as an order's is.
    await sweepAt(t, t.now() + HOLD_CANCEL_AFTER_MS + DAY);
    expect(booking().status).toBe("CANCELLED");
    expect(t.calls(t.fakes.wallet, "release")).toEqual([]);
    expect(t.calls(t.fakes.wallet, "refund")).toEqual([
      expect.objectContaining({ refType: "booking", refId: b.draftId }),
    ]);
    expect(t.events("booking.cancelled")).toHaveLength(1);
    expect(coded(t, "hold_deadline_cancelled")).toEqual([
      expect.objectContaining({ bookingId: b.draftId }),
    ]);
  });
});
