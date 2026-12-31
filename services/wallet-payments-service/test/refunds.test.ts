import { describe, expect, it } from "vitest";

import { isBalanced } from "../src/ledger";
import { uuidv7 } from "../src/lib/ids";
import { harness, key, meta, NOW, placeHold, splits, USER, VENDOR, withCard } from "./helpers";
import type { Harness } from "./helpers";
import { prng } from "./prng";

const DAY = 86_400_000;

async function charged(t: Harness, over: Parameters<typeof splits>[0] = {}) {
  const s = splits(over);
  const total = s.itemsSubtotalCents + s.serviceFeeCents + s.feesTaxCents + s.deliveryFeeShownCents;
  const h = await placeHold(t, { amountCents: total });
  await t.h.capture({ holdId: h.holdId, splits: s, idempotencyKey: key() }, meta());
  return { ...h, total };
}

const system = (
  refId: string,
  amountCents: number,
  reasonKind = "delivery_failed",
  extra: Record<string, unknown> = {},
) => ({
  refType: "order" as const,
  refId,
  amountCents,
  reasonKind,
  reason: "courier could not deliver",
  idempotencyKey: key(),
  ...extra,
});

describe("refunds: only to the card that paid, never above what was paid (§12, §20, D-089)", () => {
  it("before the charge a refund lowers or releases the card hold; nothing is charged to give back", async () => {
    const t = harness();
    withCard(t);
    const { refId, holdId } = await placeHold(t);
    await t.h.refund(system(refId, 5182, "customer_cancelled"), meta());
    expect(t.stripe.refunds).toHaveLength(0);
    expect(t.db.state.holds.find((h) => h.id === holdId)?.status).toBe("released");
    expect([...t.stripe.intents.values()][0]?.status).toBe("canceled");
    expect(t.db.state.posts).toHaveLength(0);
  });

  it("the same refund asked twice (a new key, the same ref, reason and item) moves money once", async () => {
    const t = harness();
    withCard(t);
    const { refId } = await charged(t);
    const itemId = uuidv7();
    const input = () =>
      system(refId, 500, "item_issue", { itemId, evidenceKeys: ["photos/a.jpg"] });
    const a = await t.h.refund(input(), meta());
    const b = await t.h.refund(input(), meta());
    expect(b).toEqual(a);
    expect(t.stripe.refunds).toHaveLength(1);
  });

  it("concurrent retries under one key refund once", async () => {
    const t = harness();
    withCard(t);
    const { refId } = await charged(t);
    const input = system(refId, 700);
    const results = await Promise.allSettled(
      Array.from({ length: 6 }, () => t.h.refund(input, meta())),
    );
    expect(results.every((r) => r.status === "fulfilled")).toBe(true);
    expect(t.stripe.refunds).toHaveLength(1);
    expect(t.db.state.refunds).toHaveLength(1);
  });

  it("a Stripe failure records nothing; the retry under the same key refunds once", async () => {
    const t = harness();
    withCard(t);
    const { refId } = await charged(t);
    const input = system(refId, 700);
    t.stripe.failNext("createRefund", "unavailable");
    await expect(t.h.refund(input, meta())).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(t.db.state.refunds).toHaveLength(0);
    await t.h.refund(input, meta());
    expect(t.stripe.refunds).toHaveLength(1);
  });

  it("vendor-fault refunds come out of the vendor's payable; goodwill out of the platform", async () => {
    const t = harness();
    withCard(t);
    const a = await charged(t);
    await t.h.refund(system(a.refId, 400, "vendor_declined"), meta());
    expect(t.db.balanceOf(`vendor_payable:${VENDOR}`)).toBe(-3800 + 400);
    const b = await charged(t);
    const approvalIds = [
      t.auth.staffApprove("staff-1", {
        action: "refund",
        refType: "order",
        refId: b.refId,
        amountCents: 300,
      }),
    ];
    await t.h.refundAdmin({ ...system(b.refId, 300, "goodwill"), approvalIds }, meta());
    expect(t.db.balanceOf("refund_expense")).toBe(300);
    expect(isBalanced(t.db.allLines())).toBe(true);
  });

  it("the vendor bears a vendor-fault refund only up to what it was credited; the rest is the platform's (review Medium 10)", async () => {
    const t = harness();
    withCard(t);
    const a = await charged(t); // 5182 charged, 3800 credited to the vendor
    await t.h.refund(system(a.refId, 3000, "vendor_declined"), meta());
    await t.h.refund(system(a.refId, 2182, "substitution_refused"), meta());
    expect(t.db.balanceOf(`vendor_payable:${VENDOR}`)).toBe(0);
    expect(t.db.balanceOf("refund_expense")).toBe(1382);
    expect(isBalanced(t.db.allLines())).toBe(true);
  });

  it("a second goodwill refund on the same order is its own refund, not the first one again", async () => {
    const t = harness();
    withCard(t);
    const a = await charged(t);
    for (const staff of ["staff-1", "staff-2"]) {
      const approvalIds = [
        t.auth.staffApprove(staff, {
          action: "refund",
          refType: "order",
          refId: a.refId,
          amountCents: 300,
        }),
      ];
      await t.h.refundAdmin({ ...system(a.refId, 300, "goodwill"), approvalIds }, meta());
    }
    expect(t.db.balanceOf("refund_expense")).toBe(600);
    expect(t.stripe.refunds.map((r) => r.amount)).toEqual([300, 300]);
  });

  it("property: refunds in random pieces never exceed the charge and the ledger always balances", async () => {
    for (let seed = 1; seed <= 15; seed += 1) {
      const r = prng(seed);
      const t = harness();
      withCard(t);
      const { refId, total } = await charged(t, {
        itemsSubtotalCents: r.int(500, 9000),
        commissionCents: 0,
        commissionBps: 0,
      });
      let refunded = 0;
      for (let i = 0; i < 6; i += 1) {
        const want = r.int(1, Math.max(1, Math.floor(total / 2)));
        const reason = r.pick([
          "delivery_failed",
          "customer_cancelled",
          "auto_cancelled",
          "vendor_declined",
          "over_cap_cancel",
        ]);
        try {
          await t.h.refund(system(refId, want, reason, { itemId: uuidv7() }), meta());
          refunded += want;
        } catch (error) {
          expect((error as { code: string }).code, `seed ${seed}`).toBe("REFUND_EXCEEDS_PAID");
        }
      }
      expect(refunded, `seed ${seed}`).toBeLessThanOrEqual(total);
      expect(
        t.stripe.refunds.reduce((a, x) => a + x.amount, 0),
        `seed ${seed}`,
      ).toBe(refunded);
      expect(isBalanced(t.db.allLines()), `seed ${seed}`).toBe(true);
    }
  });
});

describe("no courier to be had (D-241): decided by policy, before anything is charged", () => {
  it("no_courier gives everything back, the courier extra too, and the store is paid by Hey Dovo", async () => {
    const t = harness();
    withCard(t);
    const { refId } = await placeHold(t);
    await placeHold(t, { refId, amountCents: 300, part: "delivery_extra" });
    const input = () => system(refId, 5482, "no_courier");
    const first = await t.h.refund(input(), meta());
    expect(first).toMatchObject({ refundedCents: 5482 });
    expect(await t.h.refund(input(), meta())).toEqual(first);
    expect(t.db.state.refunds).toHaveLength(1);
    expect(t.db.state.holds.map((h) => h.status)).toEqual(["released", "released"]);
    expect([...t.stripe.intents.values()].map((i) => i.status)).toEqual(["canceled", "canceled"]);
    // Nothing was charged, so nothing is on the books until the store is paid.
    expect(t.db.state.posts).toHaveLength(0);
    await t.h.compensateVendor(
      {
        refType: "order",
        refId,
        vendorId: VENDOR,
        amountCents: 3800,
        reasonKind: "no_courier",
        idempotencyKey: key(),
      },
      meta(),
    );
    expect(t.db.balanceOf("refund_expense")).toBe(3800);
    expect(t.db.balanceOf(`vendor_payable:${VENDOR}`)).toBe(-3800);
    expect(isBalanced(t.db.allLines())).toBe(true);
  });

  it("no_courier_pickup gives back the delivery only: the rest is still held, once however often asked", async () => {
    const t = harness();
    withCard(t);
    const { refId, holdId } = await placeHold(t);
    const input = () => system(refId, 1130, "no_courier_pickup");
    const first = await t.h.refund(input(), meta());
    expect(await t.h.refund(input(), meta())).toEqual(first);
    expect(t.db.state.refunds.map((r) => [r.reasonKind, r.amountCents])).toEqual([
      ["no_courier_pickup", 1130],
    ]);
    expect(t.db.state.holds.find((h) => h.id === holdId)).toMatchObject({
      status: "held",
      amountCents: 5182 - 1130,
    });
    // Told in a text of its own, so the event says which refund it is.
    const issued = t.db.eventsOf("refund.issued");
    expect(issued.map((e) => (e.data as { reasonKind: string }).reasonKind)).toEqual([
      "no_courier_pickup",
    ]);
  });

  it("neither is a refund staff can make from the admin side", async () => {
    const t = harness();
    withCard(t);
    const { refId } = await placeHold(t);
    for (const reason of ["no_courier", "no_courier_pickup"]) {
      await expect(t.h.refundAdmin(system(refId, 100, reason), meta())).rejects.toMatchObject({
        code: "VALIDATION_FAILED",
      });
    }
    expect(t.db.state.refunds).toHaveLength(0);
  });
});

describe("two refunds on one order are two refunds (D-223)", () => {
  const extra = { part: "delivery_extra" };
  const amounts = (t: Harness) => t.db.state.refunds.map((r) => r.amountCents);
  /** An order's hold and the courier extra's, both still held. */
  async function withExtra(t: Harness) {
    const { refId } = await placeHold(t);
    await placeHold(t, { refId, amountCents: 300, part: "delivery_extra" });
    return refId;
  }

  it("the order's own and the courier extra's, for one reason: each gives back its own money, once", async () => {
    const t = harness();
    withCard(t);
    const refId = await withExtra(t);
    await t.h.refund(system(refId, 5182, "customer_cancelled"), meta());
    const first = await t.h.refund(system(refId, 300, "customer_cancelled", extra), meta());
    expect(amounts(t)).toEqual([5182, 300]);
    expect(t.db.state.holds.map((h) => h.status)).toEqual(["released", "released"]);
    expect([...t.stripe.intents.values()].map((i) => i.status)).toEqual(["canceled", "canceled"]);
    const again = await t.h.refund(system(refId, 300, "customer_cancelled", extra), meta());
    expect(again).toEqual(first);
    expect(amounts(t)).toEqual([5182, 300]);
  });

  it("the extra's refund uses the extra's money alone, though the order has more", async () => {
    const t = harness();
    withCard(t);
    const refId = await withExtra(t);
    await expect(
      t.h.refund(system(refId, 301, "customer_cancelled", extra), meta()),
    ).rejects.toMatchObject({ code: "REFUND_EXCEEDS_PAID" });
    await t.h.refund(system(refId, 300, "customer_cancelled", extra), meta());
    expect(t.db.state.holds.map((h) => [h.part, h.status, h.amountCents])).toEqual([
      ["order", "held", 5182],
      ["delivery_extra", "released", 0],
    ]);
  });

  it("the same refund under a new key moves nothing, and leaves a line in the log", async () => {
    const t = harness();
    withCard(t);
    const { refId } = await charged(t);
    const once = system(refId, 500, "vendor_declined");
    const first = await t.h.refund(once, meta());
    await t.h.refund(once, meta());
    expect(t.logs.filter((l) => l.includes("refund_repeated"))).toEqual([]);
    expect(await t.h.refund(system(refId, 500, "vendor_declined"), meta())).toEqual(first);
    expect(t.stripe.refunds.map((r) => r.amount)).toEqual([500]);
    const line = t.logs.find((l) => l.includes("refund_repeated"));
    expect(line).toContain('"level":"warn"');
  });

  it("a refund sent without its part, then with it, is two refunds: a caller never does that", async () => {
    const t = harness();
    withCard(t);
    const refId = await withExtra(t);
    await t.h.refund(system(refId, 300, "customer_cancelled"), meta());
    await t.h.refund(system(refId, 300, "customer_cancelled", extra), meta());
    expect(amounts(t)).toEqual([300, 300]);
  });

  it("a part that was never paid has nothing to give back", async () => {
    const t = harness();
    withCard(t);
    const { refId } = await placeHold(t);
    await expect(
      t.h.refund(system(refId, 300, "customer_cancelled", extra), meta()),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(amounts(t)).toEqual([]);
  });

  it("two items out of stock: each item's money goes back", async () => {
    const t = harness();
    withCard(t);
    const { refId } = await charged(t);
    await t.h.refund(system(refId, 500, "vendor_declined", { itemId: uuidv7() }), meta());
    await t.h.refund(system(refId, 700, "vendor_declined", { itemId: uuidv7() }), meta());
    expect(t.stripe.refunds.map((r) => r.amount)).toEqual([500, 700]);
  });

  it("another amount for the same refund is refused and logged, never answered with the first", async () => {
    const t = harness();
    withCard(t);
    const { refId } = await charged(t);
    const first = await t.h.refund(system(refId, 500, "vendor_declined"), meta());
    await expect(t.h.refund(system(refId, 700, "vendor_declined"), meta())).rejects.toMatchObject({
      code: "CONFLICT",
    });
    expect(t.stripe.refunds.map((r) => r.amount)).toEqual([500]);
    const line = t.logs.find((l) => l.includes("refund_conflict"));
    expect(line).toContain('"level":"error"');
    expect(line).toContain(refId);
    // The same amount is the same refund asked again.
    expect(await t.h.refund(system(refId, 500, "vendor_declined"), meta())).toEqual(first);
    expect(t.stripe.refunds).toHaveLength(1);
  });
});

describe("refund doors and staff approvals (§20, D-026)", () => {
  it("each door refuses the other's reasons", async () => {
    const t = harness();
    withCard(t);
    const { refId } = await charged(t);
    const approvalIds = [
      t.auth.staffApprove("s1", { action: "refund", refType: "order", refId, amountCents: 100 }),
    ];
    await expect(
      t.h.refund({ ...system(refId, 100, "goodwill"), approvalIds }, meta()),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    await expect(
      t.h.refundAdmin(system(refId, 100, "delivery_failed"), meta()),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    expect(t.stripe.refunds).toHaveLength(0);
  });

  it("a person-decided refund: none, wrong, one above $100, the same person twice, reused: refused; two people above $100: refunded", async () => {
    const t = harness();
    withCard(t);
    const { refId } = await charged(t, { itemsSubtotalCents: 20000, commissionCents: 1000 });
    const bound = {
      action: "refund" as const,
      refType: "order" as const,
      refId,
      amountCents: 15000,
    };
    await expect(t.h.refundAdmin(system(refId, 15000, "goodwill"), meta())).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
    });
    await expect(
      t.h.refundAdmin(
        { ...system(refId, 15000, "goodwill"), approvalIds: ["AAAAAAAAAAAAAAAAAAAAAA"] },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "APPROVAL_INVALID" });
    await expect(
      t.h.refundAdmin(
        {
          ...system(refId, 15000, "goodwill"),
          approvalIds: [t.auth.staffApprove("s1", { ...bound, amountCents: 14000 })],
        },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "APPROVAL_INVALID" });
    await expect(
      t.h.refundAdmin(
        { ...system(refId, 15000, "goodwill"), approvalIds: [t.auth.staffApprove("s1", bound)] },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "STAFF_APPROVAL_REQUIRED" });
    await expect(
      t.h.refundAdmin(
        {
          ...system(refId, 15000, "goodwill"),
          approvalIds: [t.auth.staffApprove("s1", bound), t.auth.staffApprove("s1", bound)],
        },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "APPROVAL_INVALID" });
    expect(t.stripe.refunds).toHaveLength(0);
    const two = [t.auth.staffApprove("s1", bound), t.auth.staffApprove("s2", bound)];
    await t.h.refundAdmin({ ...system(refId, 15000, "goodwill"), approvalIds: two }, meta());
    expect(t.stripe.refunds.map((r) => r.amount)).toEqual([15000]);
    await expect(
      t.h.refundAdmin({ ...system(refId, 100, "other"), approvalIds: two }, meta()),
    ).rejects.toMatchObject({ code: "APPROVAL_INVALID" });
  });

  it("a dispute outcome comes through order-booking's door with approvals", async () => {
    const t = harness();
    withCard(t);
    const { refId } = await charged(t);
    const approvalIds = [
      t.auth.staffApprove("s1", { action: "refund", refType: "order", refId, amountCents: 900 }),
    ];
    await t.h.refund({ ...system(refId, 900, "dispute_outcome"), approvalIds }, meta());
    expect(t.stripe.refunds.map((r) => r.amount)).toEqual([900]);
  });
});

describe("photo refunds (D-038): automatic up to 2 and $75 in 30 days, counting this one", () => {
  const photo = (refId: string, amountCents: number) =>
    system(refId, amountCents, "item_issue", { itemId: uuidv7(), evidenceKeys: ["photos/x.jpg"] });

  it("at the count limit: refunded; one over: REVIEW_REQUIRED, the event, nothing moves", async () => {
    const t = harness();
    withCard(t);
    const { refId } = await charged(t);
    await t.h.refund(photo(refId, 1000), meta());
    await t.h.refund(photo(refId, 1000), meta());
    await expect(t.h.refund(photo(refId, 1000), meta())).rejects.toMatchObject({
      code: "REVIEW_REQUIRED",
    });
    expect(t.stripe.refunds).toHaveLength(2);
    expect(t.db.eventsOf("refund.review_required")[0]?.data).toMatchObject({
      countInWindow: 3,
      centsInWindow: 3000,
    });
  });

  it("the amount: $75.00 exactly passes, a cent more is reviewed; the window rolls after 30 days", async () => {
    const t = harness();
    withCard(t);
    const { refId } = await charged(t, { itemsSubtotalCents: 20000, commissionCents: 1000 });
    await t.h.refund(photo(refId, 7000), meta());
    await expect(t.h.refund(photo(refId, 501), meta())).rejects.toMatchObject({
      code: "REVIEW_REQUIRED",
    });
    await t.h.refund(photo(refId, 500), meta());
    t.advance(31 * DAY);
    await t.h.refund(photo(refId, 7500), meta());
    expect(t.stripe.refunds.map((r) => r.amount)).toEqual([7000, 500, 7500]);
  });

  it("a retried photo refund counts once", async () => {
    const t = harness();
    withCard(t);
    const { refId } = await charged(t);
    const one = photo(refId, 1000);
    await t.h.refund(one, meta());
    await t.h.refund(one, meta());
    await t.h.refund(photo(refId, 1000), meta());
    expect(t.stripe.refunds).toHaveLength(2);
  });
});

describe("points and refunds (D-089 item 6): points come back as points, never as money", () => {
  it("a full refund returns the points used and takes back the points earned", async () => {
    const t = harness();
    withCard(t);
    t.db.seed.points({
      id: uuidv7(),
      userId: USER,
      kind: "earn",
      points: 3,
      entryKey: "seed",
      availableAt: new Date(NOW - DAY),
      createdAt: new Date(NOW - 9 * DAY),
    });
    const s = splits({ itemsSubtotalCents: 20000, commissionCents: 1000 });
    const total = 20000 + 250 + 133 + 799 - 300;
    const { holdId, refId } = await placeHold(t, { amountCents: total, pointsUsed: 3 });
    await t.h.capture({ holdId, splits: s, idempotencyKey: key() }, meta());
    expect(await t.h.pointsOf(USER)).toEqual({ available: 0, arriving: 2 });
    await t.h.refund(system(refId, total), meta());
    expect(t.stripe.refunds.map((r) => r.amount)).toEqual([total]);
    expect(await t.h.pointsOf(USER)).toEqual({ available: 3, arriving: 0 });
  });
});
