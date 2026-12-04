import { describe, expect, it } from "vitest";

import {
  ACCOUNT,
  accountPattern,
  allocate,
  chargeLines,
  chargeTotal,
  isBalanced,
  refundLines,
  splitsProblem,
} from "../src/ledger";
import type { Line, Splits } from "../src/ledger";
import { forAll } from "./prng";
import type { Prng } from "./prng";

const VENDOR = "0193a000-0000-7000-8000-000000000001";

/** A $40 grocery order delivered (docs/design/vault-and-points.md), courier fee $7.99 shown. */
function splits(over: Partial<Splits> = {}): Splits {
  return {
    vendorId: VENDOR,
    itemsSubtotalCents: 4000,
    vendorCollectedTaxCents: 0,
    platformRemittedItemsTaxCents: 0,
    commissionBps: 500,
    commissionCents: 200,
    serviceFeeCents: 250,
    feesTaxCents: 133,
    deliveryFeeShownCents: 799,
    deliveryBookedFeeCents: 799,
    deliveryProvider: "uber_direct",
    ...over,
  };
}

const sumOf = (lines: Line[], account: string) =>
  lines.filter((l) => l.account === account).reduce((s, l) => s + l.amountCents, 0);

/** Random valid splits: integer cents, commission rounded half up from the subtotal. */
function randomSplits(r: Prng): Splits {
  const itemsSubtotalCents = r.int(0, 200_000);
  const commissionBps = r.pick([500, 800, r.int(0, 2000)]);
  const delivery = r.int(0, 3) === 0;
  const shown = delivery ? 0 : r.int(0, 3000);
  const remits = r.int(0, 1) === 0;
  const itemsTax = r.int(0, 20_000);
  return {
    vendorId: VENDOR,
    itemsSubtotalCents,
    vendorCollectedTaxCents: remits ? 0 : itemsTax,
    platformRemittedItemsTaxCents: remits ? itemsTax : 0,
    commissionBps,
    commissionCents: Math.floor((itemsSubtotalCents * commissionBps + 5000) / 10000),
    serviceFeeCents: r.int(0, 500),
    feesTaxCents: r.int(0, 300),
    deliveryFeeShownCents: shown,
    ...(delivery
      ? {}
      : { deliveryBookedFeeCents: r.int(0, 6000), deliveryProvider: "uber_direct" }),
  };
}

describe("the charge at fulfilment (§3, §6)", () => {
  it("posts each line of the order from the source, balanced", () => {
    const lines = chargeLines(splits(), { source: ACCOUNT.stripeClearing, pointsCents: 0 });
    expect(isBalanced(lines)).toBe(true);
    expect(sumOf(lines, ACCOUNT.stripeClearing)).toBe(5182);
    expect(sumOf(lines, `vendor_payable:${VENDOR}`)).toBe(-3800);
    expect(sumOf(lines, ACCOUNT.commissionRevenue)).toBe(-200);
    expect(sumOf(lines, ACCOUNT.feeRevenue)).toBe(-250);
    expect(sumOf(lines, ACCOUNT.taxPayable)).toBe(-133);
    expect(sumOf(lines, "delivery_payable:uber_direct")).toBe(-799);
    expect(lines.some((l) => l.account === ACCOUNT.deliverySubsidy)).toBe(false);
    expect(chargeTotal(splits(), 0)).toBe(5182);
  });

  it("a dearer courier: the platform absorbs the difference; delivery_payable is the booked fee", () => {
    const lines = chargeLines(splits({ deliveryBookedFeeCents: 1099 }), {
      source: ACCOUNT.stripeClearing,
      pointsCents: 0,
    });
    expect(sumOf(lines, "delivery_payable:uber_direct")).toBe(-1099);
    expect(sumOf(lines, ACCOUNT.deliverySubsidy)).toBe(300);
    expect(sumOf(lines, ACCOUNT.stripeClearing)).toBe(5182);
    expect(isBalanced(lines)).toBe(true);
  });

  it("a cheaper courier: the platform keeps the rest as a credit to the subsidy account", () => {
    const lines = chargeLines(splits({ deliveryBookedFeeCents: 599 }), {
      source: ACCOUNT.stripeClearing,
      pointsCents: 0,
    });
    expect(sumOf(lines, "delivery_payable:uber_direct")).toBe(-599);
    expect(sumOf(lines, ACCOUNT.deliverySubsidy)).toBe(-200);
    expect(isBalanced(lines)).toBe(true);
  });

  it("a points discount: the card pays less, the vendor's payable is unchanged, the platform bears it", () => {
    const lines = chargeLines(splits(), { source: ACCOUNT.stripeClearing, pointsCents: 300 });
    expect(chargeTotal(splits(), 300)).toBe(4882);
    expect(sumOf(lines, ACCOUNT.stripeClearing)).toBe(4882);
    expect(sumOf(lines, `vendor_payable:${VENDOR}`)).toBe(-3800);
    expect(sumOf(lines, ACCOUNT.pointsExpense)).toBe(300);
    expect(isBalanced(lines)).toBe(true);
  });

  it("refuses splits that do not hold together", () => {
    expect(splitsProblem(splits(), 0)).toBeUndefined();
    expect(splitsProblem(splits({ commissionCents: 199 }), 0)).toBe("commission");
    expect(splitsProblem(splits({ deliveryProvider: undefined }), 0)).toBe("delivery_provider");
    expect(
      splitsProblem(splits({ deliveryBookedFeeCents: undefined, deliveryProvider: undefined }), 0),
    ).toBe("delivery_booked");
    // Points never pay for more than that order's service fee plus commission (D-089).
    expect(splitsProblem(splits(), 500)).toBe("points");
    expect(splitsProblem(splits(), 400)).toBeUndefined();
    // Pickup and trades: no delivery fee, no courier.
    expect(
      splitsProblem(
        splits({
          deliveryFeeShownCents: 0,
          deliveryBookedFeeCents: undefined,
          deliveryProvider: undefined,
        }),
        0,
      ),
    ).toBeUndefined();
  });

  it("property: every valid charge balances and delivery_payable equals the booked fee", () => {
    forAll(500, (r) => {
      const s = randomSplits(r);
      const pointsCents =
        100 * r.int(0, Math.min(3, Math.floor((s.serviceFeeCents + s.commissionCents) / 100)));
      const total = chargeTotal(s, pointsCents);
      if (total <= 0) return;
      expect(splitsProblem(s, pointsCents)).toBeUndefined();
      const lines = chargeLines(s, { source: ACCOUNT.stripeClearing, pointsCents });
      expect(isBalanced(lines)).toBe(true);
      expect(sumOf(lines, ACCOUNT.stripeClearing)).toBe(total);
      if (s.deliveryBookedFeeCents !== undefined && s.deliveryBookedFeeCents > 0) {
        expect(sumOf(lines, "delivery_payable:uber_direct")).toBe(-s.deliveryBookedFeeCents);
      }
      for (const line of lines) {
        expect(Number.isInteger(line.amountCents)).toBe(true);
        expect(line.amountCents).not.toBe(0);
        expect(accountPattern.test(line.account)).toBe(true);
      }
    });
  });
});

describe("refunds after the charge (§6, §12)", () => {
  const charged = chargeLines(splits(), { source: ACCOUNT.stripeClearing, pointsCents: 0 });

  it("a full refund reverses every charged line exactly", () => {
    const lines = refundLines(charged, {
      reason: "customer_cancelled",
      refundedBefore: 0,
      refundCents: 5182,
      chargedCents: 5182,
    });
    expect(isBalanced(lines)).toBe(true);
    const net = [...charged, ...lines];
    for (const account of new Set(net.map((l) => l.account))) expect(sumOf(net, account)).toBe(0);
  });

  it("partial refunds in pieces end exactly where one full refund ends", () => {
    const a = refundLines(charged, {
      reason: "delivery_failed",
      refundedBefore: 0,
      refundCents: 1001,
      chargedCents: 5182,
    });
    const b = refundLines(charged, {
      reason: "delivery_failed",
      refundedBefore: 1001,
      refundCents: 4181,
      chargedCents: 5182,
    });
    const net = [...charged, ...a, ...b];
    for (const account of new Set(net.map((l) => l.account))) expect(sumOf(net, account)).toBe(0);
  });

  it("vendor fault comes out of the vendor's payable; goodwill out of refund_expense", () => {
    const fault = refundLines(charged, {
      reason: "item_issue",
      refundedBefore: 0,
      refundCents: 500,
      chargedCents: 5182,
    });
    expect(fault).toEqual([
      { account: `vendor_payable:${VENDOR}`, amountCents: 500 },
      { account: ACCOUNT.stripeClearing, amountCents: -500 },
    ]);
    const goodwill = refundLines(charged, {
      reason: "goodwill",
      refundedBefore: 0,
      refundCents: 500,
      chargedCents: 5182,
    });
    expect(goodwill).toEqual([
      { account: ACCOUNT.refundExpense, amountCents: 500 },
      { account: ACCOUNT.stripeClearing, amountCents: -500 },
    ]);
  });

  it("property: any sequence of partial refunds balances and never reverses more than charged", () => {
    forAll(300, (r) => {
      const s = randomSplits(r);
      const pointsCents =
        100 * r.int(0, Math.min(3, Math.floor((s.serviceFeeCents + s.commissionCents) / 100)));
      const total = chargeTotal(s, pointsCents);
      if (total <= 0) return;
      const lines = chargeLines(s, { source: ACCOUNT.stripeClearing, pointsCents });
      let refunded = 0;
      const all = [...lines];
      while (refunded < total) {
        const piece = r.int(1, total - refunded);
        const out = refundLines(lines, {
          reason: "customer_cancelled",
          refundedBefore: refunded,
          refundCents: piece,
          chargedCents: total,
        });
        expect(isBalanced(out)).toBe(true);
        expect(sumOf(out, ACCOUNT.stripeClearing)).toBe(-piece);
        all.push(...out);
        refunded += piece;
      }
      for (const account of new Set(all.map((l) => l.account))) expect(sumOf(all, account)).toBe(0);
    });
  });
});

describe("allocate", () => {
  it("splits a share of each value so the parts add up exactly", () => {
    expect(allocate([-3800, -200, -250, -133, -799, 5182], 1, 3)).toEqual(
      allocate([-3800, -200, -250, -133, -799, 5182], 1, 3),
    );
    const parts = allocate([-100, -100, -100], 1, 3);
    expect(parts.reduce((a, b) => a + b, 0)).toBe(-100);
    expect(allocate([7, -7], 1, 2).reduce((a, b) => a + b, 0)).toBe(0);
  });
});
