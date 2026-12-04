import { describe, expect, it } from "vitest";

import {
  earnFromOrder,
  POINT_CENTS,
  pointsBackOnRefund,
  spendableAtHold,
  POINTS_RULES,
} from "../src/points";
import { forAll } from "./prng";

describe("Dovo Points (docs/ALGORITHMS.md §6, D-089 items 5 and 7)", () => {
  it("1 point = 100 cents; the rules are the owner's", () => {
    expect(POINT_CENTS).toBe(100);
    expect(POINTS_RULES).toMatchObject({
      centsPerPoint: 10_000,
      welcomePoints: 2,
      welcomeAfterOrders: 2,
      arriveAfterDays: 7,
      maxPerOrder: 3,
      inactivityMonths: 12,
    });
  });

  it("earns 1 point per $100 of pre-tax subtotal, carrying progress between orders", () => {
    expect(earnFromOrder({ carryCents: 0, subtotalCents: 9_999 })).toEqual({
      points: 0,
      carryCents: 9_999,
    });
    expect(earnFromOrder({ carryCents: 9_999, subtotalCents: 1 })).toEqual({
      points: 1,
      carryCents: 0,
    });
    expect(earnFromOrder({ carryCents: 5_000, subtotalCents: 25_500 })).toEqual({
      points: 3,
      carryCents: 500,
    });
  });

  it("spends at most 3 points, never more than held, never past the order total", () => {
    expect(spendableAtHold({ requested: 3, available: 7, amountCents: 5_000 })).toBe(true);
    expect(spendableAtHold({ requested: 4, available: 7, amountCents: 5_000 })).toBe(false);
    expect(spendableAtHold({ requested: 2, available: 1, amountCents: 5_000 })).toBe(false);
    expect(spendableAtHold({ requested: 0, available: 0, amountCents: 5_000 })).toBe(true);
    expect(spendableAtHold({ requested: -1, available: 9, amountCents: 5_000 })).toBe(false);
  });

  it("a full refund gives back every point spent; the card only its cash part", () => {
    expect(
      pointsBackOnRefund({
        chargedCents: 4_882,
        pointsUsed: 3,
        refundedBefore: 0,
        refundCents: 4_882,
        returnedBefore: 0,
      }),
    ).toBe(3);
  });

  it("property: points come back in proportion, as whole points, never more than were spent", () => {
    forAll(400, (r) => {
      const chargedCents = r.int(1, 100_000);
      const pointsUsed = r.int(0, 3);
      let refunded = 0;
      let returned = 0;
      while (refunded < chargedCents) {
        const piece = r.int(1, chargedCents - refunded);
        const back = pointsBackOnRefund({
          chargedCents,
          pointsUsed,
          refundedBefore: refunded,
          refundCents: piece,
          returnedBefore: returned,
        });
        expect(Number.isInteger(back)).toBe(true);
        expect(back).toBeGreaterThanOrEqual(0);
        refunded += piece;
        returned += back;
        expect(returned).toBeLessThanOrEqual(pointsUsed);
        expect(returned).toBeLessThanOrEqual(
          Math.floor((pointsUsed * refunded) / chargedCents) +
            (refunded === chargedCents ? pointsUsed : 0),
        );
      }
      expect(returned).toBe(pointsUsed);
    });
  });
});
