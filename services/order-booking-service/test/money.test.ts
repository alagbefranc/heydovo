import { PickupCode, Settings, Totals } from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import {
  afterRequote,
  bpsOf,
  cancelRefund,
  compensation,
  feeShown,
  noReplyOutcome,
  paymentPlan,
  priceOrder,
  quoteAtConfirmation,
  withinCap,
} from "../src/money";
import { canonicalJson, sha256Hex, summaryHash } from "../src/summary";
import { hashPickupCode, newPickupCode } from "../src/pickup";

const S = Settings.parse({});
const RATES = { items: { grocery: 0, prepared_food: 500 }, fees: 1300 };

describe("pricing (§3)", () => {
  it("rounds half up at each line, never on the total only", () => {
    expect(bpsOf(10, 500)).toBe(1); // 0.5 → 1
    expect(bpsOf(9, 500)).toBe(0); // 0.45 → 0
    expect(bpsOf(250, 1300)).toBe(33); // 32.5 → 33
    expect(bpsOf(1000, -150)).toBe(-15);
  });

  it("adds up the summary with tax per item category and per fee", () => {
    const priced = priceOrder({
      lines: [
        { unitPriceCents: 399, qty: 3, taxCategory: "grocery" },
        { unitPriceCents: 1099, qty: 1, taxCategory: "prepared_food" },
        { unitPriceCents: 10, qty: 1, taxCategory: "prepared_food" },
      ],
      deliveryFeeCents: 799,
      serviceFeeCents: 250,
      rates: RATES,
    });
    // 1197 + 1099 + 10; tax 0 + 54.95→55 + 0.5→1; fees 103.87→104 and 32.5→33.
    expect(priced.totals).toEqual({
      itemsSubtotalCents: 2306,
      itemsTaxCents: 56,
      feesTaxCents: 137,
      taxCents: 193,
      deliveryFeeCents: 799,
      serviceFeeCents: 250,
      totalCents: 3548,
    });
    expect(priced.deliveryFeeTaxCents).toBe(104);
    expect(Totals.safeParse(priced.totals).success).toBe(true);
  });

  it("refuses an item whose tax category has no rate (never guesses a tax)", () => {
    expect(() =>
      priceOrder({
        lines: [{ unitPriceCents: 100, qty: 1, taxCategory: "alcohol" }],
        deliveryFeeCents: 0,
        serviceFeeCents: 250,
        rates: RATES,
      }),
    ).toThrow();
  });

  it("the fee shown is the quote adjusted by deliveryFeeAdjustmentBps, half up", () => {
    expect(feeShown(799, 0)).toBe(799);
    expect(feeShown(799, 1000)).toBe(879); // 79.9 → 80
    expect(feeShown(1000, -500)).toBe(950);
  });
});

describe("the payment plan (D-089 item 4: never split)", () => {
  it("a saved card and no limit: all approved with the PIN", () => {
    expect(paymentPlan(3000, { walletApprovals: "allowed" }, true)).toEqual({
      walletCents: 3000,
      linkCents: 0,
    });
  });
  it("after a PIN reset: within the allowance by PIN, above it entirely by link", () => {
    const capped = { walletApprovals: "capped" as const, remainingCents: 5000 };
    expect(paymentPlan(5000, capped, true)).toEqual({ walletCents: 5000, linkCents: 0 });
    expect(paymentPlan(5001, capped, true)).toEqual({ walletCents: 0, linkCents: 5001 });
  });
  it("blocked, or no saved card: by payment link", () => {
    expect(paymentPlan(100, { walletApprovals: "blocked" }, true).linkCents).toBe(100);
    expect(paymentPlan(100, { walletApprovals: "allowed" }, false).linkCents).toBe(100);
  });
});

describe("delivery quotes and the cap (§19, D-022, D-037)", () => {
  it("at confirmation a new fee within the cap keeps the fee shown; above it the summary changes", () => {
    expect(quoteAtConfirmation(800, 1300, S)).toEqual({ changed: false });
    expect(quoteAtConfirmation(800, 1301, S)).toEqual({ changed: true });
  });

  it("at booking a fee up to shown plus the cap books", () => {
    expect(withinCap(800, 1300, S)).toBe(true);
    expect(withinCap(800, 1301, S)).toBe(false);
  });

  it("after the re-quote: within the cap books, a part above it under $1 is absorbed, else asked", () => {
    expect(afterRequote(800, 1300, S)).toEqual({ kind: "book" });
    expect(afterRequote(800, 1399, S)).toEqual({ kind: "absorb_below_ask", absorbedCents: 599 });
    expect(afterRequote(800, 1400, S)).toEqual({ kind: "ask", extraCents: 100 });
  });

  it("no reply: absorb a rise up to $15, cancel above it", () => {
    expect(noReplyOutcome(800, 2300, S)).toEqual({ kind: "absorb", riseCents: 1500 });
    expect(noReplyOutcome(800, 2301, S)).toEqual({ kind: "cancel", riseCents: 1501 });
  });

  it("the vendor's compensation is the items subtotal minus the normal commission", () => {
    expect(compensation(2306, 500)).toBe(2191); // 115.3 → 115
  });
});

describe("refunds at each cancellation point (§12)", () => {
  const totals = {
    itemsSubtotalCents: 2000,
    itemsTaxCents: 100,
    feesTaxCents: 137,
    taxCents: 237,
    deliveryFeeCents: 799,
    serviceFeeCents: 250,
    totalCents: 3286,
  };
  const order = (status: string, courierBooked = false) => ({
    status,
    totals,
    deliveryFeeTaxCents: 104,
    courierBooked,
  });

  it("nothing paid yet: nothing to refund", () => {
    for (const s of ["DRAFT", "SUMMARY_SHOWN", "AWAITING_PAYMENT"]) {
      expect(cancelRefund(order(s))).toEqual({ refundCents: 0, keptCents: 0 });
    }
  });
  it("before the vendor accepts: everything, service fee included", () => {
    expect(cancelRefund(order("CONFIRMED"))).toEqual({ refundCents: 3286, keptCents: 0 });
  });
  it("after accept, before pickup: minus the prepared items", () => {
    for (const s of ["ACCEPTED", "PREPARING", "READY", "READY_FOR_PICKUP"]) {
      expect(cancelRefund(order(s))).toEqual({ refundCents: 1186, keptCents: 2100 });
    }
  });
  it("once a courier is booked: minus the courier fee and its tax too", () => {
    expect(cancelRefund(order("COURIER_ASSIGNED", true))).toEqual({
      refundCents: 283,
      keptCents: 3003,
    });
  });
  it("after pickup: no cancellation", () => {
    for (const s of ["PICKED_UP", "DELIVERED", "COLLECTED", "COMPLETED", "CANCELLED"]) {
      expect(cancelRefund(order(s))).toBeUndefined();
    }
  });
});

describe("summary hash (§4)", () => {
  it("is sha256 of canonical JSON: key order does not matter, values do", async () => {
    expect(canonicalJson({ b: 1, a: [{ d: 2, c: 1 }] })).toBe('{"a":[{"c":1,"d":2}],"b":1}');
    const base = {
      vendorId: "v",
      locationId: "l",
      fulfilment: "pickup" as const,
      items: [{ productId: "p", qty: 1, unitPriceCents: 100 }],
      addressId: null,
      deliveryFeeCents: 0,
      serviceFeeCents: 250,
      taxCents: 13,
      totalCents: 363,
      paymentPlan: { walletCents: 363, linkCents: 0 },
    };
    const h = await summaryHash(base);
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(h).toBe(await sha256Hex(canonicalJson(base)));
    expect(await summaryHash({ ...base, totalCents: 364 })).not.toBe(h);
    expect(
      await summaryHash({ ...base, paymentPlan: { walletCents: 0, linkCents: 363 } }),
    ).not.toBe(h);
  });
});

describe("pickup codes (§16, D-048)", () => {
  it("are 6 characters of the alphabet with a letter and a digit", () => {
    for (let i = 0; i < 500; i++) expect(PickupCode.safeParse(newPickupCode()).success).toBe(true);
  });
  it("are stored only as a hash bound to the order", async () => {
    const code = newPickupCode();
    const h = await hashPickupCode("order-1", code);
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(h).not.toContain(code);
    expect(await hashPickupCode("order-2", code)).not.toBe(h);
  });
});
