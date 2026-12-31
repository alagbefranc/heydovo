import { deliveryServiceEvents, walletPaymentsEvents } from "@heydovo/contracts";
import { fakeError } from "@heydovo/sdk/testing";
import { describe, expect, it } from "vitest";

import { bookCourier } from "../src/courier";
import { uuidv7 } from "../src/lib/ids";
import {
  keepingAnswers,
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
 * A courier the order does not know of yet: its booking's answer was lost, or a courier's event came
 * before it (D-239). Whatever ends the order then, that courier is found under the booking's own key
 * and cancelled, never left running at Hey Dovo's cost; and a live order's courier never is.
 */

const SWEEP = "00000000-0000-7000-8000-000000000099";

async function sweeps(t: T, minutes: number) {
  for (let i = 0; i < minutes; i++) {
    t.advance(MINUTE);
    await t.h.runDue(SWEEP);
  }
}

/** The first `n` answers never arrive: the courier is booked, and the order does not know it. */
const lostFirst = (t: T, n = 1) =>
  keepingAnswers(t, (_booked, asked) => {
    if (asked <= n) throw new Error("connection lost");
  });

const cancelBy = (t: T, refId: string, by = "staff") =>
  t.h.cancel({ refId, by, reason: "no courier", confirm: true, idempotencyKey: key() }, meta());

const cancels = (t: T) => t.calls(t.fakes.delivery, "cancel");
const releases = (t: T) => t.calls(t.fakes.wallet, "release");
const courierSteps = (t: T, id: string) =>
  t.order(id).settlements.filter((s) => s.kind === "cancel_delivery");
const alerts = (t: T) => t.alerts.map((a) => [a.record["kind"], a.record["step"]]);
const refusedLines = (t: T) => t.lines.filter((l) => l.includes("settlement refused"));

describe("cancelled while the courier's answer is lost", () => {
  for (const by of ["staff", "vendor"]) {
    it(`by ${by}: asked for once more under its own key, and that courier cancelled`, async () => {
      const t = setup();
      const booking = lostFirst(t);
      const d = await ready(t);
      expect(t.order(d.draftId)).toMatchObject({ status: "READY", courierPending: true });
      expect(t.order(d.draftId).deliveryId).toBeUndefined();

      await cancelBy(t, d.draftId, by);
      expect(t.order(d.draftId).status).toBe("CANCELLED");
      expect(cancels(t)).toEqual([
        { deliveryId: booking.courier(), idempotencyKey: `${d.draftId}:cancel-delivery` },
      ]);
      expect(booking.keys).toHaveLength(2);
      expect(new Set(booking.keys).size).toBe(1);
      // What the customer gets back is what it was, no courier being known at that moment: the
      // delivery and service fees with their tax.
      expect(releases(t)).toEqual([expect.objectContaining({ amountCents: 800 + 96 + 250 + 30 })]);

      await sweeps(t, 90);
      expect(booking.keys).toHaveLength(2);
      expect(cancels(t)).toHaveLength(1);
      expect(t.alerts).toEqual([]);
    });
  }

  it("delivery-service still down: the customer's money at once, the courier once it answers", async () => {
    const t = setup();
    // The booking, then the cancellation's own ask and its one retry.
    const booking = lostFirst(t, 3);
    const d = await ready(t);
    await cancelBy(t, d.draftId);
    expect(releases(t)).toHaveLength(1);
    expect(cancels(t)).toEqual([]);
    await sweeps(t, 1);
    expect(cancels(t)).toEqual([
      { deliveryId: booking.courier(), idempotencyKey: `${d.draftId}:cancel-delivery` },
    ]);
    expect(new Set(booking.keys).size).toBe(1);
    expect(courierSteps(t, d.draftId)).toMatchObject([{ done: true }]);
    expect(releases(t)).toHaveLength(1);
  });

  it("no answer for an hour: staff told once, and asked for until there is one", async () => {
    const t = setup();
    const booking = lostFirst(t, Infinity);
    const d = await ready(t);
    await cancelBy(t, d.draftId);
    await sweeps(t, 75);
    expect(alerts(t)).toEqual([["settlement_stuck", "cancel_delivery"]]);
    const asked = booking.keys.length;
    await sweeps(t, 20);
    expect(booking.keys.length).toBeGreaterThan(asked);
    expect(new Set(booking.keys).size).toBe(1);
    expect(cancels(t)).toEqual([]);
    expect(t.alerts).toHaveLength(1);
  });

  it("no answer for two hours: no longer asked for, off the sweep's list, and a person told to check", async () => {
    const t = setup();
    const booking = lostFirst(t, Infinity);
    const d = await ready(t);
    await cancelBy(t, d.draftId);
    await sweeps(t, 119);
    expect(alerts(t)).toEqual([["settlement_stuck", "cancel_delivery"]]);
    expect(courierSteps(t, d.draftId)[0]?.refused).toBeUndefined();
    await sweeps(t, 12);
    expect(alerts(t)).toEqual([
      ["settlement_stuck", "cancel_delivery"],
      ["settlement_refused", "cancel_delivery"],
    ]);
    expect(courierSteps(t, d.draftId)).toMatchObject([{ done: true, refused: true }]);
    const asked = booking.keys.length;
    await sweeps(t, 24 * 60);
    expect(booking.keys).toHaveLength(asked);
    expect(t.alerts).toHaveLength(2);
    expect(cancels(t)).toEqual([]);
  });

  it("a courier the order does know is still cancelled however long delivery-service is down", async () => {
    const t = setup();
    const d = await ready(t);
    t.control.fails.cancel = "UNAVAILABLE";
    await cancelBy(t, d.draftId);
    await sweeps(t, 180);
    expect(courierSteps(t, d.draftId)[0]?.refused).toBeUndefined();
    delete t.control.fails.cancel;
    await sweeps(t, 11);
    expect(courierSteps(t, d.draftId)).toMatchObject([{ done: true }]);
  });

  for (const code of ["QUOTE_EXPIRED", "NO_COVERAGE", "COURIER_REFUSED", "NOT_FOUND"]) {
    it(`${code}: no courier was ever booked, so there is none to cancel and nobody to tell`, async () => {
      const t = setup();
      t.control.fails.book = "UNAVAILABLE";
      const d = await ready(t);
      t.control.fails.book = code;
      await cancelBy(t, d.draftId);
      expect(cancels(t)).toEqual([]);
      expect(courierSteps(t, d.draftId)).toMatchObject([{ done: true }]);
      const asked = t.calls(t.fakes.delivery, "book").length;
      await sweeps(t, 90);
      expect(t.calls(t.fakes.delivery, "book")).toHaveLength(asked);
      expect(t.alerts).toEqual([]);
      expect(refusedLines(t)).toEqual([]);
    });
  }

  it("the order has another delivery (CONFLICT): never asked again, staff told", async () => {
    const t = setup();
    t.control.fails.book = "UNAVAILABLE";
    const d = await ready(t);
    t.control.fails.book = "CONFLICT";
    await cancelBy(t, d.draftId);
    const asked = t.calls(t.fakes.delivery, "book").length;
    await sweeps(t, 5);
    expect(t.calls(t.fakes.delivery, "book")).toHaveLength(asked);
    expect(alerts(t)).toEqual([["settlement_refused", "cancel_delivery"]]);
  });

  it("cancelled while the booking is being answered: that courier cancelled, in one step", async () => {
    const t = setup();
    let orderId = "";
    const booking = keepingAnswers(t, async (_booked, asked) => {
      if (asked === 1) throw new Error("connection lost");
      if (asked === 2) await cancelBy(t, orderId);
    });
    orderId = (await ready(t)).draftId;
    await bookCourier(t.deps, orderId, SWEEP);
    expect(t.order(orderId).status).toBe("CANCELLED");
    expect(courierSteps(t, orderId)).toMatchObject([
      { key: `${orderId}:cancel-delivery`, deliveryId: booking.courier(), done: true },
    ]);
    // Under one key, so once at delivery-service, whichever of the two asks first.
    const asked = cancels(t).length;
    expect(new Set(cancels(t).map((c) => JSON.stringify(c)))).toEqual(
      new Set([
        JSON.stringify({
          deliveryId: booking.courier(),
          idempotencyKey: `${orderId}:cancel-delivery`,
        }),
      ]),
    );
    await sweeps(t, 30);
    expect(cancels(t)).toHaveLength(asked);
  });

  it("the cancellation is told that none was booked, and the booking still on its way books one: cancelled", async () => {
    const t = setup();
    let orderId = "";
    const booking = keepingAnswers(t, async (_booked, asked) => {
      if (asked === 1) throw new Error("connection lost");
      if (asked === 2) await cancelBy(t, orderId);
      if (asked === 3) throw fakeError("NO_COVERAGE");
    });
    orderId = (await ready(t)).draftId;
    await bookCourier(t.deps, orderId, SWEEP);
    expect(cancels(t)).toEqual([
      { deliveryId: booking.courier(), idempotencyKey: `${orderId}:cancel-delivery` },
    ]);
    expect(courierSteps(t, orderId)).toMatchObject([{ done: true }]);
  });

  for (const answer of ["NO_COVERAGE", "CONFLICT"] as const) {
    it(`the search's answer (${answer}) comes after our booking named the courier: that courier still cancelled`, async () => {
      const t = setup();
      let orderId = "";
      let cancelling: Promise<unknown> = Promise.resolve();
      let searching: () => void = () => undefined;
      const searched = new Promise<void>((resolve) => (searching = resolve));
      let named: () => void = () => undefined;
      const nameSaved = new Promise<void>((resolve) => (named = resolve));
      const booking = keepingAnswers(t, async (_booked, asked) => {
        if (asked === 1) throw new Error("connection lost");
        if (asked === 2) {
          cancelling = cancelBy(t, orderId);
          await searched;
        }
        if (asked === 3) {
          searching();
          await nameSaved;
          throw fakeError(answer);
        }
      });
      orderId = (await ready(t)).draftId;
      // Our booking's answer is saved, and its courier cannot be cancelled at that moment.
      t.control.fails.cancel = "UNAVAILABLE";
      await bookCourier(t.deps, orderId, SWEEP);
      expect(courierSteps(t, orderId)).toMatchObject([{ deliveryId: booking.courier() }]);
      delete t.control.fails.cancel;
      const before = cancels(t).length;
      named();
      await cancelling;
      await sweeps(t, 1);
      expect(cancels(t).slice(before)).toEqual([
        { deliveryId: booking.courier(), idempotencyKey: `${orderId}:cancel-delivery` },
      ]);
      expect(courierSteps(t, orderId)).toMatchObject([{ done: true }]);
      expect(must(courierSteps(t, orderId)[0]).refused).toBeUndefined();
    });
  }

  it("no booking was asked for: nothing to look for", async () => {
    const t = setup();
    const d = await preparing(t);
    t.control.fails.quote = "UNAVAILABLE";
    await t.h.markReady({ ref: d.ref, actor: staff(), idempotencyKey: key() }, meta());
    expect(t.order(d.draftId)).toMatchObject({ status: "READY", courierPending: true });
    await cancelBy(t, d.draftId);
    expect(courierSteps(t, d.draftId)).toEqual([]);
    expect(t.calls(t.fakes.delivery, "book")).toEqual([]);
  });

  it("a courier nobody can find never holds back a payment that comes late", async () => {
    const t = setup();
    // The extra is by payment link; nobody answers, so the rise is absorbed and the courier asked for.
    t.control.quotes = [800, 1500, 1500];
    t.control.fails.book = "UNAVAILABLE";
    const d = await ready(t);
    const { extraCents } = must(t.events("delivery.over_cap")[0]).data as { extraCents: number };
    must(t.order(d.draftId).overCap).extraPlan = { walletCents: 0, linkCents: extraCents };
    await sweeps(t, 20);
    expect(t.order(d.draftId).bookingQuoteId).toBeDefined();
    await cancelBy(t, d.draftId);
    await t.deliver(walletPaymentsEvents["payment.succeeded"], {
      userId: USER,
      refType: "order",
      refId: d.draftId,
      amountCents: extraCents,
      method: "link",
    });
    expect(t.calls(t.fakes.wallet, "refund")).toEqual([
      expect.objectContaining({ amountCents: extraCents, part: "delivery_extra" }),
    ]);
    expect(courierSteps(t, d.draftId)[0]?.done).toBeUndefined();
  });

  it("nor hides that payment's own trouble: its refund tried each minute at first, and staff told of it too", async () => {
    const t = setup();
    t.control.quotes = [800, 1500, 1500];
    t.control.fails.book = "UNAVAILABLE";
    const d = await ready(t);
    const { extraCents } = must(t.events("delivery.over_cap")[0]).data as { extraCents: number };
    must(t.order(d.draftId).overCap).extraPlan = { walletCents: 0, linkCents: extraCents };
    await sweeps(t, 20);
    await cancelBy(t, d.draftId);
    await sweeps(t, 65);
    expect(alerts(t)).toContainEqual(["settlement_stuck", "cancel_delivery"]);
    t.control.fails.refund = "UNAVAILABLE";
    await t.deliver(walletPaymentsEvents["payment.succeeded"], {
      userId: USER,
      refType: "order",
      refId: d.draftId,
      amountCents: extraCents,
      method: "link",
    });
    const refunds = () => t.calls(t.fakes.wallet, "refund").length;
    const first = refunds();
    await sweeps(t, 8);
    // Each of the eight sweeps asks once, which the client sends twice (`same-key-once`).
    expect(refunds()).toBe(first + 2 * 8);
    expect(alerts(t)).not.toContainEqual(["settlement_stuck", "refund"]);
    await sweeps(t, 70);
    expect(alerts(t)).toContainEqual(["settlement_stuck", "refund"]);
    delete t.control.fails.refund;
    await sweeps(t, 11);
    const steps = t.order(d.draftId).settlements.filter((s) => s.kind === "refund");
    expect(steps).toMatchObject([{ done: true }]);
  });
});

describe("a courier's event before our own booking's answer", () => {
  type Progress = "delivery.assigned" | "delivery.picked_up" | "delivery.delivered";
  const TRACK = "https://track.example.test/courier";
  const event = (t: T, type: Progress, orderId: string, deliveryId: string) =>
    t.deliver(deliveryServiceEvents[type], {
      deliveryId,
      orderId,
      provider: "uber_direct",
      trackingUrl: TRACK,
      etaAt: new Date(t.now() + 20 * MINUTE).toISOString(),
    });

  it("the answer never comes: the order knows its courier, and cancels it when it is cancelled", async () => {
    const t = setup();
    const booking = lostFirst(t);
    const d = await ready(t);
    await event(t, "delivery.assigned", d.draftId, booking.courier());
    expect(t.order(d.draftId)).toMatchObject({
      status: "COURIER_ASSIGNED",
      deliveryId: booking.courier(),
      deliveryProvider: "uber_direct",
      trackingUrl: TRACK,
      etaAt: new Date(t.now() + 20 * MINUTE),
    });
    await cancelBy(t, d.draftId);
    expect(cancels(t)).toEqual([
      { deliveryId: booking.courier(), idempotencyKey: `${d.draftId}:cancel-delivery` },
    ]);
    expect(booking.keys).toHaveLength(1);
  });

  for (const [type, status] of [
    ["delivery.assigned", "COURIER_ASSIGNED"],
    ["delivery.picked_up", "PICKED_UP"],
    ["delivery.delivered", "COMPLETED"],
  ] as const) {
    it(`${type} while the answer is on its way: that courier is never cancelled, its fee kept`, async () => {
      const t = setup();
      let orderId = "";
      const booking = keepingAnswers(t, async ({ deliveryId }, asked) => {
        if (asked === 1) throw new Error("connection lost");
        await event(t, type, orderId, deliveryId);
      });
      orderId = (await ready(t)).draftId;
      await bookCourier(t.deps, orderId, SWEEP);
      expect(cancels(t)).toEqual([]);
      expect(t.order(orderId)).toMatchObject({
        status,
        deliveryId: booking.courier(),
        deliveryBookedFeeCents: 800,
      });
      expect(courierSteps(t, orderId)).toEqual([]);
    });
  }

  it("delivery.failed while the answer is on its way: everything back, no courier to cancel", async () => {
    const t = setup();
    let orderId = "";
    keepingAnswers(t, async ({ deliveryId }, asked) => {
      if (asked === 1) throw new Error("connection lost");
      await t.deliver(deliveryServiceEvents["delivery.failed"], {
        deliveryId,
        orderId,
        provider: "uber_direct",
        reasonCode: "courier_lost",
      });
    });
    orderId = (await ready(t)).draftId;
    await bookCourier(t.deps, orderId, SWEEP);
    expect(t.order(orderId).status).toBe("DELIVERY_FAILED");
    expect(cancels(t)).toEqual([]);
    expect(courierSteps(t, orderId)).toEqual([]);
  });

  it("a courier already known is never replaced by an event's", async () => {
    const t = setup();
    const d = await ready(t);
    const { deliveryId, trackingUrl } = t.order(d.draftId);
    await event(t, "delivery.assigned", d.draftId, uuidv7(t.now()));
    expect(t.order(d.draftId)).toMatchObject({
      status: "COURIER_ASSIGNED",
      deliveryId,
      trackingUrl,
    });
  });

  it("an event for an ended order changes nothing", async () => {
    const t = setup();
    t.control.fails.book = "QUOTE_EXPIRED";
    const d = await ready(t);
    await cancelBy(t, d.draftId);
    await event(t, "delivery.assigned", d.draftId, uuidv7(t.now()));
    expect(t.order(d.draftId).status).toBe("CANCELLED");
    expect(t.order(d.draftId).deliveryId).toBeUndefined();
  });
});
