import { describe, expect, it } from "vitest";

import { uuidv7 } from "../src/lib/ids";
import { POINT_CENTS, pointsBackBeforeCharge, pointsInUse } from "../src/points";
import { harness, key, meta, NOW, placeHold, splits, USER, withCard } from "./helpers";
import type { Harness } from "./helpers";
import { forAll } from "./prng";

/**
 * Points on the partial paths before the charge (D-159 and D-161, the owner's two answers of 2026-12-07):
 * a refund of an order paid partly with points goes back in proportion; and when the store has
 * accepted and only the prepared items are charged, Hey Dovo covers the points above that charge's
 * fee plus commission ("Hey Dovo covers it"): the points cap applies to the order as approved, not
 * to each partial charge.
 *
 * The order: $51.82 (items $40.00, commission $2.00, service fee $2.50, fees tax $1.33, delivery
 * $7.99), 3 points, so the card holds $48.82.
 */
const DAY = 86_400_000;
const CARD_CENTS = 4882;

async function withPoints(t: Harness, points = 3) {
  t.db.seed.points({
    id: uuidv7(),
    userId: USER,
    kind: "earn",
    points,
    entryKey: `seed-${uuidv7()}`,
    availableAt: new Date(NOW - DAY),
    createdAt: new Date(NOW - 9 * DAY),
  });
  return placeHold(t, { amountCents: CARD_CENTS, pointsUsed: 3 });
}

const available = async (t: Harness) => (await t.h.pointsOf(USER)).available;

describe("a partial release before the charge gives the points back in proportion (D-159)", () => {
  it("counted cumulatively, as whole points rounded down; the release that ends the hold gives back every point left", async () => {
    const t = harness();
    withCard(t);
    const { holdId } = await withPoints(t);
    expect(await available(t)).toBe(0);
    // Half the card's amount: 3 × 2441 / 4882 = 1.5, so 1 point.
    await t.h.release({ holdId, amountCents: 2441, idempotencyKey: key() }, meta());
    expect(await available(t)).toBe(1);
    // One cent more: 3 × 2442 / 4882 = 1.5006, still 1 in all, none more.
    await t.h.release({ holdId, amountCents: 1, idempotencyKey: key() }, meta());
    expect(await available(t)).toBe(1);
    // The rest: the hold ends, and the 2 points left come back.
    await t.h.release({ holdId, idempotencyKey: key() }, meta());
    expect(await available(t)).toBe(3);
    expect(t.db.state.holds.find((h) => h.id === holdId)).toMatchObject({
      status: "released",
      pointsReturned: 3,
    });
  });

  it("a release retried with its key gives the points back once", async () => {
    const t = harness();
    withCard(t);
    const { holdId } = await withPoints(t);
    const k = key();
    await t.h.release({ holdId, amountCents: 2441, idempotencyKey: k }, meta());
    await t.h.release({ holdId, amountCents: 2441, idempotencyKey: k }, meta());
    expect(await available(t)).toBe(1);
  });

  it("a refund before the charge (it lowers the hold) gives them back the same way", async () => {
    const t = harness();
    withCard(t);
    const { holdId, refId } = await withPoints(t);
    await t.h.refund(
      {
        refType: "order",
        refId,
        amountCents: 2441,
        reasonKind: "substitution_refused",
        reason: "item unavailable",
        idempotencyKey: key(),
      },
      meta(),
    );
    expect(t.db.state.holds.find((h) => h.id === holdId)?.amountCents).toBe(2441);
    expect(await available(t)).toBe(1);
  });
});

describe("races and the end of a hold", () => {
  it("a release that gives a point back while the charge is being made: the charge refuses, nothing is posted", async () => {
    const t = harness();
    withCard(t);
    const { holdId } = await withPoints(t);
    const capturePaymentIntent = t.deps.stripe.capturePaymentIntent.bind(t.deps.stripe);
    t.deps.stripe.capturePaymentIntent = async (input) => {
      const out = await capturePaymentIntent(input);
      // Half the card amount released meanwhile: 1 point comes back, 2 stay in use.
      await t.h.release({ holdId, amountCents: 2441, idempotencyKey: key() }, meta());
      return out;
    };
    // Prepared with 3 points in use: 2591 - 300 = 2291, under what is still held after the release.
    const left = splits({ itemsSubtotalCents: 1409, commissionCents: 70 });
    const k = key();
    await expect(
      t.h.capture({ holdId, splits: left, idempotencyKey: k }, meta()),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(t.db.state.posts).toHaveLength(0);
    // Stripe took the charge before the refusal, and it stays unrecorded: the same class as the
    // capture race in test/holds.test.ts, for reconciliation (docs/PENDING.md). A retry does not
    // record it either.
    expect([...t.stripe.intents.values()][0]?.status).toBe("succeeded");
    t.deps.stripe.capturePaymentIntent = capturePaymentIntent;
    await expect(
      t.h.capture({ holdId, splits: left, idempotencyKey: k }, meta()),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(t.db.state.posts).toHaveLength(0);
  });

  it("a refund that ends the hold after a partial release gives back every point still out", async () => {
    const t = harness();
    withCard(t);
    const { holdId, refId } = await withPoints(t);
    await t.h.release({ holdId, amountCents: 2441, idempotencyKey: key() }, meta());
    expect(await available(t)).toBe(1);
    await t.h.refund(
      {
        refType: "order",
        refId,
        amountCents: 2441,
        reasonKind: "customer_cancelled",
        reason: "changed my mind",
        idempotencyKey: key(),
      },
      meta(),
    );
    expect(t.db.state.holds.find((h) => h.id === holdId)).toMatchObject({
      status: "released",
      pointsReturned: 3,
    });
    expect(await available(t)).toBe(3);
  });
});

describe("the charge after a partial release", () => {
  it("discounts only the points still used, and the card pays the rest of what is left", async () => {
    const t = harness();
    withCard(t);
    const { holdId } = await withPoints(t);
    // Half the order went (its card share released, 1 point back): 2 points still used.
    await t.h.release({ holdId, amountCents: 2441, idempotencyKey: key() }, meta());
    // What is left: items $14.09 (commission $0.70), service fee, fees tax and delivery: $25.91.
    const left = splits({ itemsSubtotalCents: 1409, commissionCents: 70 });
    expect(await t.h.capture({ holdId, splits: left, idempotencyKey: key() }, meta())).toEqual({
      holdId,
      capturedCents: 2591 - 200,
    });
    expect(t.db.balanceOf("points_discount_expense")).toBe(200);
  });

  it("Hey Dovo covers the points above a partial charge's fee plus commission: a cancellation once the store accepted is charged, never refused", async () => {
    const t = harness();
    withCard(t);
    const { holdId } = await withPoints(t);
    // The customer cancels once the store accepted: the prepared items are kept ($40.00, no
    // service fee, no delivery), the rest given back as the card's share: 1182 × 4882 / 5182.
    await t.h.release({ holdId, amountCents: 1113, idempotencyKey: key() }, meta());
    expect(await available(t)).toBe(0);
    const kept = splits({
      serviceFeeCents: 0,
      feesTaxCents: 0,
      deliveryFeeShownCents: 0,
      deliveryBookedFeeCents: undefined,
      deliveryProvider: undefined,
    });
    // 3 points ($3.00) against a commission of $2.00 and no fee: covered, not refused.
    expect(await t.h.capture({ holdId, splits: kept, idempotencyKey: key() }, meta())).toEqual({
      holdId,
      capturedCents: 4000 - 300,
    });
    expect(t.db.balanceOf("points_discount_expense")).toBe(300);
    // The store is paid for its items in full, less its commission.
    expect(t.db.state.holds.find((h) => h.id === holdId)).toMatchObject({
      status: "captured",
      capturedCents: 3700,
    });
  });

  it("the order as approved (nothing released) keeps the cap: points above its fee plus commission are refused", async () => {
    const t = harness();
    withCard(t);
    t.db.seed.points({
      id: uuidv7(),
      userId: USER,
      kind: "earn",
      points: 3,
      entryKey: "seed-cap",
      availableAt: new Date(NOW - DAY),
      createdAt: new Date(NOW - 9 * DAY),
    });
    // Items $9.00 (commission $0.45): fee plus commission is $2.95, under 3 points. Held exactly
    // what the charge would be (900 + 250 - 300), so only the cap can refuse it.
    const small = await placeHold(t, { amountCents: 850, pointsUsed: 3 });
    const smallSplits = splits({
      itemsSubtotalCents: 900,
      commissionCents: 45,
      deliveryFeeShownCents: 0,
      deliveryBookedFeeCents: undefined,
      deliveryProvider: undefined,
      feesTaxCents: 0,
    });
    await expect(
      t.h.capture({ holdId: small.holdId, splits: smallSplits, idempotencyKey: key() }, meta()),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
  });
});

describe("a refund after a charge that followed a partial release", () => {
  it("gives back the points of that charge in proportion, not the points first approved", async () => {
    const t = harness();
    withCard(t);
    const { holdId, refId } = await withPoints(t);
    await t.h.release({ holdId, amountCents: 2441, idempotencyKey: key() }, meta());
    const left = splits({ itemsSubtotalCents: 1409, commissionCents: 70 });
    await t.h.capture({ holdId, splits: left, idempotencyKey: key() }, meta());
    const before = await available(t);
    // 1200 of the 2391 charged: the charge carried 2 points, 2 × 1200 / 2391 = 1.004, so 1.
    await t.h.refund(
      {
        refType: "order",
        refId,
        amountCents: 1200,
        reasonKind: "delivery_failed",
        reason: "courier could not deliver",
        idempotencyKey: key(),
      },
      meta(),
    );
    expect((await available(t)) - before).toBe(1);
    // The rest: every point of the charge is back (3 in all with the release's 1).
    await t.h.refund(
      {
        refType: "order",
        refId,
        amountCents: 1191,
        reasonKind: "customer_cancelled",
        reason: "changed my mind",
        idempotencyKey: key(),
      },
      meta(),
    );
    expect(t.db.state.holds.find((h) => h.id === holdId)?.pointsReturned).toBe(3);
  });
});

describe("property: partial give-backs before the charge, then the charge of what is left", () => {
  it("points back are the cumulative share of what was released, rounded down, and the charge never exceeds what is still held", () => {
    forAll(2000, (r) => {
      const points = r.int(1, 3);
      const total = r.int(points * POINT_CENTS + 50, 20_000);
      const held = total - points * POINT_CENTS;
      const h = { heldCents: held, amountCents: held, pointsUsed: points, pointsReturned: 0 };
      let left = total;
      // order-booking gives back pieces of the order, each as the card's share (rounded down).
      for (let i = r.int(0, 4); i > 0 && left > 1; i -= 1) {
        const piece = r.int(1, left - 1);
        const cents = Math.floor((piece * held) / total);
        h.pointsReturned += pointsBackBeforeCharge(h, cents);
        h.amountCents -= cents;
        left -= piece;
      }
      // Points back are the cumulative share of the card amount released, rounded down.
      const released = held - h.amountCents;
      expect(h.pointsReturned).toBe(
        released >= held ? points : Math.floor((points * released) / held),
      );
      const charge = left - pointsInUse(h) * POINT_CENTS;
      expect(charge).toBeLessThanOrEqual(h.amountCents);
    });
  });
});
