import { describe, expect, it } from "vitest";

import { isBalanced } from "../src/ledger";
import { uuidv7 } from "../src/lib/ids";
import {
  CARD,
  harness,
  key,
  meta,
  NOW,
  OTHER_USER,
  placeHold,
  splits,
  USER,
  withCard,
} from "./helpers";
import { forAll } from "./prng";

const DAY = 86_400_000;

describe("hold: a PIN-approved hold on a saved card (D-089, docs/ALGORITHMS.md §8)", () => {
  it("no hold without a valid approval: missing, expired, reused, wrong amount, wrong user, wrong order", async () => {
    const t = harness();
    withCard(t);
    const refId = uuidv7();
    const bound = { userId: USER, refType: "order" as const, refId, amountCents: 5182 };
    const base = { userId: USER, refType: "order" as const, refId, amountCents: 5182 };
    const cases = [
      { ...base, approvalId: "AAAAAAAAAAAAAAAAAAAAAA" },
      { ...base, approvalId: t.auth.approve(bound, { expired: true }) },
      { ...base, approvalId: t.auth.approve({ ...bound, amountCents: 5000 }) },
      { ...base, approvalId: t.auth.approve({ ...bound, userId: OTHER_USER }) },
      { ...base, approvalId: t.auth.approve({ ...bound, refId: uuidv7() }) },
    ];
    for (const input of cases) {
      await expect(t.h.hold({ ...input, idempotencyKey: key() }, meta())).rejects.toMatchObject({
        code: "APPROVAL_INVALID",
      });
    }
    const used = t.auth.approve(bound);
    await t.h.hold({ ...base, approvalId: used, idempotencyKey: key() }, meta());
    await t.h.release({ holdId: t.db.state.holds[0]?.id ?? "", idempotencyKey: key() }, meta());
    // The same approval again under another key: refused (one use).
    await expect(
      t.h.hold({ ...base, approvalId: used, idempotencyKey: key() }, meta()),
    ).rejects.toMatchObject({ code: "APPROVAL_INVALID" });
    expect([...t.stripe.intents.values()]).toHaveLength(1);
  });

  it("the approval binds the card chosen on the approve page and the points, both ways (D-156 item 5): another card or other points is refused", async () => {
    const t = harness();
    withCard(t);
    const second = "0193a000-0000-7000-8000-000000000302";
    withCard(t, USER, second);
    const refId = uuidv7();
    const bound = { userId: USER, refType: "order" as const, refId, amountCents: 4882 };
    const base = { ...bound, idempotencyKey: "" };
    t.db.seed.points({
      id: uuidv7(),
      userId: USER,
      kind: "earn",
      points: 5,
      refType: "order",
      refId: uuidv7(),
      entryKey: `earn:${uuidv7()}`,
      availableAt: new Date(NOW - DAY),
      createdAt: new Date(NOW - 8 * DAY),
    });
    // Given for the second card with 3 points: only exactly that redeems it.
    const both = { ...bound, savedCardId: second, pointsUsed: 3 };
    const refused = [
      { ...base, approvalId: t.auth.approve(both), pointsUsed: 3 },
      { ...base, approvalId: t.auth.approve(both), savedCardId: second },
      { ...base, approvalId: t.auth.approve(both), savedCardId: CARD, pointsUsed: 3 },
      { ...base, approvalId: t.auth.approve(bound), savedCardId: second },
      { ...base, approvalId: t.auth.approve(bound), pointsUsed: 1 },
    ];
    for (const input of refused) {
      await expect(t.h.hold({ ...input, idempotencyKey: key() }, meta())).rejects.toMatchObject({
        code: "APPROVAL_INVALID",
      });
    }
    await t.h.hold(
      {
        ...base,
        approvalId: t.auth.approve(both),
        savedCardId: second,
        pointsUsed: 3,
        idempotencyKey: key(),
      },
      meta(),
    );
    expect(t.db.state.holds[0]).toMatchObject({ savedCardId: second, pointsUsed: 3 });
  });

  it("a retry with the same key answers the same hold, asking neither auth-security nor Stripe again", async () => {
    const t = harness();
    withCard(t);
    const refId = uuidv7();
    const input = {
      userId: USER,
      refType: "order" as const,
      refId,
      amountCents: 2000,
      approvalId: t.auth.approve({ userId: USER, refType: "order", refId, amountCents: 2000 }),
      idempotencyKey: key(),
    };
    const a = await t.h.hold(input, meta());
    const b = await t.h.hold(input, meta());
    expect(b).toEqual(a);
    expect(t.auth.calls).toEqual(["redeemApproval"]);
    expect(t.stripe.calls.filter((c) => c === "createPaymentIntent")).toHaveLength(1);
    await expect(t.h.hold({ ...input, amountCents: 2001 }, meta())).rejects.toMatchObject({
      code: "IDEMPOTENCY_KEY_REUSED",
    });
  });

  it("a lost database after Stripe held: the retry finds Stripe's same hold, never a second one", async () => {
    const t = harness();
    withCard(t);
    const refId = uuidv7();
    const input = {
      userId: USER,
      refType: "order" as const,
      refId,
      amountCents: 2000,
      approvalId: t.auth.approve({ userId: USER, refType: "order", refId, amountCents: 2000 }),
      idempotencyKey: key(),
    };
    // The key lookup and the card lookup succeed; the write transaction after Stripe fails.
    const original = t.db.store.tx.bind(t.db.store);
    let n = 0;
    t.db.store.tx = (actor, work, access) =>
      ++n === 3 ? Promise.reject(new Error("db down")) : original(actor, work, access);
    await expect(t.h.hold(input, meta())).rejects.toMatchObject({ code: "UNAVAILABLE" });
    t.db.store.tx = original;
    const out = await t.h.hold(input, meta());
    expect([...t.stripe.intents.keys()]).toHaveLength(1);
    expect(t.db.state.holds[0]?.id).toBe((out as { holdId: string }).holdId);
  });

  it("no saved card, or a card that is not the user's: refused before the approval is spent", async () => {
    const t = harness();
    const refId = uuidv7();
    const approval = t.auth.approve({ userId: USER, refType: "order", refId, amountCents: 100 });
    await expect(
      t.h.hold(
        {
          userId: USER,
          refType: "order",
          refId,
          amountCents: 100,
          approvalId: approval,
          idempotencyKey: key(),
        },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "INSUFFICIENT_FUNDS" });
    withCard(t, OTHER_USER, "0193a000-0000-7000-8000-000000000399");
    withCard(t);
    await expect(
      t.h.hold(
        {
          userId: USER,
          refType: "order",
          refId,
          amountCents: 100,
          approvalId: approval,
          savedCardId: "0193a000-0000-7000-8000-000000000399",
          idempotencyKey: key(),
        },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "INSUFFICIENT_FUNDS" });
    expect(t.auth.calls).toEqual([]);
  });

  // A decline and 3-D Secure run against Stripe's test cards in test/integration (D-126).
  it("Stripe unreachable: UNAVAILABLE (ours, not the customer's card), no hold", async () => {
    const t = harness();
    withCard(t);
    t.stripe.failNext("createPaymentIntent", "unavailable");
    await expect(placeHold(t)).rejects.toMatchObject({ code: "UNAVAILABLE" });
  });

  it("the over-cap extra is a second hold beside the order's own (D-022); a second live hold for one part is refused", async () => {
    const t = harness();
    withCard(t);
    const { refId } = await placeHold(t);
    const extra = await placeHold(t, { refId, amountCents: 300, part: "delivery_extra" });
    expect(t.db.state.holds.map((h) => h.part)).toEqual(["order", "delivery_extra"]);
    expect(extra.holdId).not.toBe(t.db.state.holds[0]?.id);
    await expect(placeHold(t, { refId })).rejects.toMatchObject({ code: "LIMIT_EXCEEDED" });
  });

  it("Dovo Points: at most 3, never more than arrived; spent at the hold, given back on a release", async () => {
    const t = harness();
    withCard(t);
    t.db.seed.points({
      id: uuidv7(),
      userId: USER,
      kind: "earn",
      points: 5,
      entryKey: "seed-1",
      availableAt: new Date(NOW - DAY),
      createdAt: new Date(NOW - 8 * DAY),
    });
    t.db.seed.points({
      id: uuidv7(),
      userId: USER,
      kind: "earn",
      points: 1,
      entryKey: "seed-2",
      availableAt: new Date(NOW + DAY),
      createdAt: new Date(NOW),
    });
    await expect(placeHold(t, { pointsUsed: 4 })).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
    });
    const { holdId } = await placeHold(t, { amountCents: 4882, pointsUsed: 3 });
    expect(await t.h.pointsOf(USER)).toEqual({ available: 2, arriving: 1 });
    await expect(placeHold(t, { pointsUsed: 3 })).rejects.toMatchObject({ code: "LIMIT_EXCEEDED" });
    await t.h.release({ holdId, idempotencyKey: key() }, meta());
    expect(await t.h.pointsOf(USER)).toEqual({ available: 5, arriving: 1 });
  });
});

describe("points are spent under a lock on the customer (review Medium 7)", () => {
  it("the hold's spend reads the balance only after locking the customer's points", async () => {
    const t = harness();
    withCard(t);
    t.db.seed.points({
      id: uuidv7(),
      userId: USER,
      kind: "earn",
      points: 3,
      entryKey: "seed-1",
      availableAt: new Date(NOW - DAY),
      createdAt: new Date(NOW - 8 * DAY),
    });
    const order: string[] = [];
    const inner = t.deps.store;
    t.deps.store = {
      tx: (actor, work, access) =>
        inner.tx(
          actor,
          (tx) =>
            work({
              ...tx,
              lockKey: (method, k) => {
                order.push(`lock:${method}:${k}`);
                return tx.lockKey(method, k);
              },
              insertPoints: (entry) => {
                order.push(`points:${entry.kind}`);
                return tx.insertPoints(entry);
              },
            }),
          access,
        ),
    };
    await placeHold(t, { amountCents: 4882, pointsUsed: 3 });
    const lock = order.indexOf(`lock:points:${USER}`);
    expect(lock).toBeGreaterThanOrEqual(0);
    expect(lock).toBeLessThan(order.indexOf("points:spend"));
  });
});

describe("capture: the charge at fulfilment, never more than approved (D-089 item 3)", () => {
  it("a captured or released hold cannot be captured again; an unknown hold is NOT_FOUND", async () => {
    const t = harness();
    withCard(t);
    const { holdId } = await placeHold(t);
    const k = key();
    await t.h.capture({ holdId, splits: splits(), idempotencyKey: k }, meta());
    expect(await t.h.capture({ holdId, splits: splits(), idempotencyKey: k }, meta())).toEqual({
      holdId,
      capturedCents: 5182,
    });
    await expect(
      t.h.capture({ holdId, splits: splits(), idempotencyKey: key() }, meta()),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      t.h.capture({ holdId: uuidv7(), splits: splits(), idempotencyKey: key() }, meta()),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(t.db.state.posts).toHaveLength(1);
  });

  it("points used: the card pays the total less the points, the platform bears them, never above fee plus commission", async () => {
    const t = harness();
    withCard(t);
    t.db.seed.points({
      id: uuidv7(),
      userId: USER,
      kind: "earn",
      points: 3,
      entryKey: "seed-3",
      availableAt: new Date(NOW - DAY),
      createdAt: new Date(NOW - 9 * DAY),
    });
    const { holdId } = await placeHold(t, { amountCents: 4882, pointsUsed: 3 });
    expect(await t.h.capture({ holdId, splits: splits(), idempotencyKey: key() }, meta())).toEqual({
      holdId,
      capturedCents: 4882,
    });
    expect(t.db.balanceOf("points_discount_expense")).toBe(300);
    // A small order whose fee plus commission is under the points: refused at the charge.
    const t2 = harness();
    withCard(t2);
    t2.db.seed.points({
      id: uuidv7(),
      userId: USER,
      kind: "earn",
      points: 3,
      entryKey: "seed-4",
      availableAt: new Date(NOW - DAY),
      createdAt: new Date(NOW - 9 * DAY),
    });
    const small = await placeHold(t2, { amountCents: 900, pointsUsed: 3 });
    const smallSplits = splits({
      itemsSubtotalCents: 1000,
      commissionCents: 50,
      deliveryFeeShownCents: 0,
      deliveryBookedFeeCents: undefined,
      deliveryProvider: undefined,
      feesTaxCents: 0,
    });
    await expect(
      t2.h.capture({ holdId: small.holdId, splits: smallSplits, idempotencyKey: key() }, meta()),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
  });

  it("earns points that arrive 7 days later, and 2 welcome points at the second completed order", async () => {
    const t = harness();
    withCard(t);
    for (const subtotal of [6000, 6000]) {
      const amount = subtotal + 250 + 133 + 799;
      const { holdId } = await placeHold(t, { amountCents: amount });
      await t.h.capture(
        {
          holdId,
          splits: splits({ itemsSubtotalCents: subtotal, commissionCents: subtotal / 20 }),
          idempotencyKey: key(),
        },
        meta(),
      );
    }
    expect(await t.h.pointsOf(USER)).toEqual({ available: 0, arriving: 3 });
    t.advance(7 * DAY);
    expect(await t.h.pointsOf(USER)).toEqual({ available: 3, arriving: 0 });
  });

  it("a trades booking past the card-hold window is charged off-session at the job's end; an order is not", async () => {
    const t = harness();
    withCard(t);
    const booking = await placeHold(t, { refType: "booking", amountCents: 8000 });
    const order = await placeHold(t, { amountCents: 5182 });
    t.stripe.expireAuthorisations();
    const trades = splits({
      itemsSubtotalCents: 7000,
      commissionBps: 800,
      commissionCents: 560,
      serviceFeeCents: 250,
      feesTaxCents: 33,
      deliveryFeeShownCents: 0,
      deliveryBookedFeeCents: undefined,
      deliveryProvider: undefined,
    });
    expect(
      await t.h.capture({ holdId: booking.holdId, splits: trades, idempotencyKey: key() }, meta()),
    ).toEqual({ holdId: booking.holdId, capturedCents: 7283 });
    const offSession = [...t.stripe.intents.values()].find((p) => p.offSession);
    expect(offSession).toMatchObject({ amount: 7283, status: "succeeded" });
    await expect(
      t.h.capture({ holdId: order.holdId, splits: splits(), idempotencyKey: key() }, meta()),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("a capture Stripe refuses is charged off-session only when the authorisation lapsed (review High 2)", async () => {
    const trades = splits({
      itemsSubtotalCents: 7000,
      commissionBps: 800,
      commissionCents: 560,
      serviceFeeCents: 250,
      feesTaxCents: 33,
      deliveryFeeShownCents: 0,
      deliveryBookedFeeCents: undefined,
      deliveryProvider: undefined,
    });
    const intentOf = (t: ReturnType<typeof harness>, holdId: string) => {
      const id = t.db.state.holds.find((h) => h.id === holdId)?.stripePaymentIntentId ?? "";
      const pi = t.stripe.intents.get(id);
      if (pi === undefined) throw new Error("no intent");
      return pi;
    };
    // Already captured at Stripe (the database write after it failed), for this amount: recorded,
    // never charged again.
    const t = harness();
    withCard(t);
    const booking = await placeHold(t, { refType: "booking", amountCents: 8000 });
    Object.assign(intentOf(t, booking.holdId), { status: "succeeded", captured: 7283 });
    expect(
      await t.h.capture({ holdId: booking.holdId, splits: trades, idempotencyKey: key() }, meta()),
    ).toEqual({ holdId: booking.holdId, capturedCents: 7283 });
    expect([...t.stripe.intents.values()].filter((p) => p.offSession)).toHaveLength(0);
    // Captured at Stripe for another amount (the splits changed on a retry): refused, no new charge.
    const u = harness();
    withCard(u);
    const other = await placeHold(u, { refType: "booking", amountCents: 8000 });
    Object.assign(intentOf(u, other.holdId), { status: "succeeded", captured: 8000 });
    await expect(
      u.h.capture({ holdId: other.holdId, splits: trades, idempotencyKey: key() }, meta()),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    // Cancelled by a release racing the capture (not lapsed): refused, no new charge.
    Object.assign(intentOf(u, other.holdId), { status: "canceled", captured: 0 });
    await expect(
      u.h.capture({ holdId: other.holdId, splits: trades, idempotencyKey: key() }, meta()),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect([...u.stripe.intents.values()].filter((p) => p.offSession)).toHaveLength(0);
    expect(u.db.state.posts).toHaveLength(0);
  });

  it("property: retried and concurrent captures post once and never charge above the hold", async () => {
    for (let seed = 1; seed <= 20; seed += 1) {
      const t = harness();
      withCard(t);
      const amount = 3000 + seed * 137;
      const { holdId } = await placeHold(t, { amountCents: amount });
      const subtotal = Math.floor((amount - 250 - 133 - 799) * (0.5 + (seed % 5) / 10));
      const s = splits({
        itemsSubtotalCents: subtotal,
        commissionCents: Math.floor((subtotal * 500 + 5000) / 10000),
      });
      const k = key();
      const results = await Promise.allSettled(
        Array.from({ length: 5 }, () =>
          t.h.capture({ holdId, splits: s, idempotencyKey: k }, meta()),
        ),
      );
      expect(results.every((r) => r.status === "fulfilled")).toBe(true);
      expect(t.db.state.posts).toHaveLength(1);
      const pi = [...t.stripe.intents.values()][0];
      expect(pi?.captured).toBeLessThanOrEqual(amount);
      expect(isBalanced(t.db.allLines())).toBe(true);
    }
    forAll(1, () => undefined);
  });
});

describe("release (§6, §12)", () => {
  it("a part released while Stripe captures: the capture rechecks the amount under the lock and refuses", async () => {
    const t = harness();
    withCard(t);
    const { holdId } = await placeHold(t);
    const capturePaymentIntent = t.deps.stripe.capturePaymentIntent.bind(t.deps.stripe);
    t.deps.stripe.capturePaymentIntent = async (input) => {
      const out = await capturePaymentIntent(input);
      await t.h.release({ holdId, amountCents: 1000, idempotencyKey: key() }, meta());
      return out;
    };
    await expect(
      t.h.capture({ holdId, splits: splits(), idempotencyKey: key() }, meta()),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(t.db.state.posts).toHaveLength(0);
  });

  it("a whole release cancels the hold at Stripe and costs nothing; a part lowers what may be charged", async () => {
    const t = harness();
    withCard(t);
    const a = await placeHold(t);
    expect(await t.h.release({ holdId: a.holdId, idempotencyKey: key() }, meta())).toEqual({
      holdId: a.holdId,
      releasedCents: 5182,
    });
    expect([...t.stripe.intents.values()][0]?.status).toBe("canceled");
    expect(t.db.eventsOf("hold.released")).toHaveLength(1);
    await expect(
      t.h.release({ holdId: a.holdId, idempotencyKey: key() }, meta()),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    const b = await placeHold(t);
    expect(
      await t.h.release({ holdId: b.holdId, amountCents: 1000, idempotencyKey: key() }, meta()),
    ).toEqual({ holdId: b.holdId, releasedCents: 1000 });
    await expect(
      t.h.capture({ holdId: b.holdId, splits: splits(), idempotencyKey: key() }, meta()),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    expect(t.db.state.posts).toHaveLength(0);
  });
});

describe("a booking's final extra (D-166 items 2, 3, 4, 12; D-169 item 5)", () => {
  const trades = (over: Partial<ReturnType<typeof splits>> = {}) =>
    splits({
      commissionBps: 800,
      serviceFeeCents: 0,
      feesTaxCents: 0,
      deliveryFeeShownCents: 0,
      deliveryBookedFeeCents: undefined,
      deliveryProvider: undefined,
      ...over,
    });

  it("a saved card's higher final price is a second PIN hold beside the call-out, redeemed for user, ref, amount and card", async () => {
    const t = harness();
    withCard(t);
    const callOut = await placeHold(t, { refType: "booking", amountCents: 8000 });
    const extra = await placeHold(t, {
      refType: "booking",
      refId: callOut.refId,
      amountCents: 4520,
      part: "final_extra",
    });
    expect(t.db.state.holds.map((h) => [h.part, h.kind, h.amountCents])).toEqual([
      ["order", "card", 8000],
      ["final_extra", "card", 4520],
    ]);
    const pi = [...t.stripe.intents.values()].find((p) => p.metadata["holdId"] === extra.holdId);
    expect(pi).toMatchObject({ amount: 4520, status: "requires_capture", offSession: false });
    expect(pi?.metadata).toMatchObject({ part: "final_extra", refType: "booking" });
    // One live final extra per booking.
    await expect(
      placeHold(t, {
        refType: "booking",
        refId: callOut.refId,
        amountCents: 100,
        part: "final_extra",
      }),
    ).rejects.toMatchObject({ code: "LIMIT_EXCEEDED" });
    // An approval for another amount does not hold the extra (§8).
    const other = uuidv7();
    const approvalId = t.auth.approve({
      userId: USER,
      refType: "booking",
      refId: other,
      amountCents: 999,
    });
    await expect(
      t.h.hold(
        {
          userId: USER,
          refType: "booking",
          refId: other,
          amountCents: 1000,
          approvalId,
          part: "final_extra",
          idempotencyKey: key(),
        },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "APPROVAL_INVALID" });
  });

  it("points on a final extra are refused before the approval is spent (D-166 item 12)", async () => {
    const t = harness();
    withCard(t);
    const refId = uuidv7();
    const bound = { userId: USER, refType: "booking" as const, refId, amountCents: 4520 };
    const approvalId = t.auth.approve(bound);
    await expect(
      t.h.hold(
        { ...bound, approvalId, part: "final_extra", pointsUsed: 1, idempotencyKey: key() },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    expect([...t.stripe.intents.values()]).toHaveLength(0);
    await expect(
      t.h.hold({ ...bound, approvalId, part: "final_extra", idempotencyKey: key() }, meta()),
    ).resolves.toBeDefined();
  });

  it("a link payer's higher final price: a pay link for the difference only, its own part", async () => {
    const t = harness();
    const refId = uuidv7();
    const input = {
      userId: USER,
      refType: "booking" as const,
      refId,
      amountCents: 4520,
      part: "final_extra" as const,
      summaryHash: "a".repeat(64),
    };
    const first = (await t.h.createPaymentLink({ ...input, idempotencyKey: key() }, meta())) as {
      url: string;
    };
    expect(t.stripe.sessions).toHaveLength(1);
    expect(t.stripe.sessions[0]).toMatchObject({
      amount: 4520,
      metadata: { part: "final_extra", refType: "booking", refId },
    });
    expect(t.db.state.links.map((l) => l.part)).toEqual(["final_extra"]);
    // A retry under a new key while it is open reuses it.
    const again = (await t.h.createPaymentLink({ ...input, idempotencyKey: key() }, meta())) as {
      url: string;
    };
    expect(again.url).toBe(first.url);
    expect(t.stripe.sessions).toHaveLength(1);
  });

  it("the final part is charged with the booking: commission is 8% of the final pre-tax total, whichever part is captured first", async () => {
    for (const extraFirst of [false, true]) {
      const t = harness();
      withCard(t);
      // 7001 alone is 560 (560.08); 56 alone is 4 (4.48); 7057 is 565 (564.56), not 564.
      const callOut = await placeHold(t, { refType: "booking", amountCents: 7001 });
      const extra = await placeHold(t, {
        refType: "booking",
        refId: callOut.refId,
        amountCents: 56,
        part: "final_extra",
      });
      const callOutSplits = (commissionCents: number) =>
        trades({ itemsSubtotalCents: 7001, commissionCents });
      const extraSplits = (commissionCents: number) =>
        trades({ itemsSubtotalCents: 56, commissionCents });
      const steps = extraFirst
        ? [
            { holdId: extra.holdId, wrong: extraSplits(5), right: extraSplits(4) },
            { holdId: callOut.holdId, wrong: callOutSplits(560), right: callOutSplits(561) },
          ]
        : [
            { holdId: callOut.holdId, wrong: callOutSplits(561), right: callOutSplits(560) },
            { holdId: extra.holdId, wrong: extraSplits(4), right: extraSplits(5) },
          ];
      for (const step of steps) {
        await expect(
          t.h.capture({ holdId: step.holdId, splits: step.wrong, idempotencyKey: key() }, meta()),
        ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
        await t.h.capture(
          { holdId: step.holdId, splits: step.right, idempotencyKey: key() },
          meta(),
        );
      }
      const commission = t.db.state.posts
        .flatMap((p) => p.lines)
        .filter((l) => l.account === "platform_commission_revenue")
        .reduce((sum, l) => sum + l.amountCents, 0);
      expect(commission).toBe(-565);
      expect(t.db.state.holds.map((h) => h.status)).toEqual(["captured", "captured"]);
    }
  });

  it("an order's parts keep their own rounding (orders unchanged): the booking rule would refuse this", async () => {
    const t = harness();
    withCard(t);
    // 4010 at 5% is 201 (200.5); 10 alone is 1 (0.5); together 4020 is 201 (201.0), so the booking
    // rule would want 0 for the extra. An order's extra keeps its own rounding.
    const { refId, holdId } = await placeHold(t, { amountCents: 4010 + 250 + 133 + 799 });
    const extra = await placeHold(t, { refId, amountCents: 310, part: "delivery_extra" });
    await t.h.capture(
      {
        holdId,
        splits: splits({ itemsSubtotalCents: 4010, commissionCents: 201 }),
        idempotencyKey: key(),
      },
      meta(),
    );
    const extraSplits = (commissionCents: number) =>
      splits({
        itemsSubtotalCents: 10,
        commissionCents,
        serviceFeeCents: 0,
        feesTaxCents: 0,
        deliveryFeeShownCents: 300,
        deliveryBookedFeeCents: 300,
      });
    await expect(
      t.h.capture({ holdId: extra.holdId, splits: extraSplits(0), idempotencyKey: key() }, meta()),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    await expect(
      t.h.capture({ holdId: extra.holdId, splits: extraSplits(1), idempotencyKey: key() }, meta()),
    ).resolves.toMatchObject({ capturedCents: 310 });
  });

  it("no Dovo Points for a booking: neither part earns, nor counts toward the welcome points", async () => {
    const t = harness();
    withCard(t);
    const callOut = await placeHold(t, { refType: "booking", amountCents: 20000 });
    const extra = await placeHold(t, {
      refType: "booking",
      refId: callOut.refId,
      amountCents: 10000,
      part: "final_extra",
    });
    await t.h.capture(
      {
        holdId: callOut.holdId,
        splits: trades({ itemsSubtotalCents: 20000, commissionCents: 1600 }),
        idempotencyKey: key(),
      },
      meta(),
    );
    await t.h.capture(
      {
        holdId: extra.holdId,
        splits: trades({ itemsSubtotalCents: 10000, commissionCents: 800 }),
        idempotencyKey: key(),
      },
      meta(),
    );
    expect(t.db.state.holds.map((h) => h.pointsEarned)).toEqual([0, 0]);
    expect(t.db.state.points).toHaveLength(0);
    // The customer's next order is their first completed one: no welcome points yet.
    const order = await placeHold(t, { amountCents: 6000 + 250 + 133 + 799 });
    await t.h.capture(
      {
        holdId: order.holdId,
        splits: splits({ itemsSubtotalCents: 6000, commissionCents: 300 }),
        idempotencyKey: key(),
      },
      meta(),
    );
    t.advance(7 * DAY);
    expect(await t.h.pointsOf(USER)).toEqual({ available: 0, arriving: 0 });
  });
  it("one PIN approval places one hold (review F1): the call-out's approval and key under part final_extra is refused", async () => {
    const t = harness();
    withCard(t);
    const refId = uuidv7();
    const bound = { userId: USER, refType: "booking" as const, refId, amountCents: 8000 };
    const approvalId = t.auth.approve(bound);
    const idempotencyKey = key();
    await t.h.hold({ ...bound, approvalId, idempotencyKey }, meta());
    await expect(
      t.h.hold({ ...bound, approvalId, part: "final_extra", idempotencyKey }, meta()),
    ).rejects.toMatchObject({ code: "APPROVAL_INVALID" });
    expect(t.db.state.holds.map((h) => h.part)).toEqual(["order"]);
    expect([...t.stripe.intents.values()]).toHaveLength(1);
    // The order part's own retry still answers the same hold (its redeem key is unchanged).
    await expect(t.h.hold({ ...bound, approvalId, idempotencyKey }, meta())).resolves.toEqual({
      holdId: t.db.state.holds[0]?.id,
    });
  });

  it("an extra under Stripe's 50-cent minimum is refused before the approval is spent or Stripe is asked", async () => {
    const t = harness();
    withCard(t);
    const refId = uuidv7();
    const bound = { userId: USER, refType: "booking" as const, refId, amountCents: 49 };
    const approvalId = t.auth.approve(bound);
    await expect(
      t.h.hold({ ...bound, approvalId, part: "final_extra", idempotencyKey: key() }, meta()),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    await expect(
      t.h.createPaymentLink(
        { ...bound, part: "final_extra", summaryHash: "a".repeat(64), idempotencyKey: key() },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    expect(t.auth.calls).not.toContain("redeemApproval");
    expect([...t.stripe.intents.values()]).toHaveLength(0);
    expect(t.stripe.sessions).toHaveLength(0);
    expect(t.db.state.holds).toHaveLength(0);
    // 50 cents is enough.
    const fifty = { ...bound, amountCents: 50 };
    await expect(
      t.h.hold(
        { ...fifty, approvalId: t.auth.approve(fifty), part: "final_extra", idempotencyKey: key() },
        meta(),
      ),
    ).resolves.toBeDefined();
  });

  it("a final extra's approval binds the card chosen on the page: another card is refused, the chosen one held", async () => {
    const t = harness();
    withCard(t);
    const second = "0193a000-0000-7000-8000-000000000302";
    t.db.seed.card(
      {
        id: second,
        userId: USER,
        paymentMethodId: "pm_second",
        brand: "mastercard",
        last4: "4444",
        expMonth: 9,
        expYear: 2029,
        isDefault: false,
        createdAt: new Date(NOW - 500),
      },
      `cus_fake${USER.slice(-8)}`,
    );
    const refId = uuidv7();
    const bound = { userId: USER, refType: "booking" as const, refId, amountCents: 4520 };
    const approvalId = t.auth.approve({ ...bound, savedCardId: second });
    await expect(
      t.h.hold(
        { ...bound, approvalId, part: "final_extra", savedCardId: CARD, idempotencyKey: key() },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "APPROVAL_INVALID" });
    const held = (await t.h.hold(
      { ...bound, approvalId, part: "final_extra", savedCardId: second, idempotencyKey: key() },
      meta(),
    )) as { holdId: string };
    const pi = [...t.stripe.intents.values()].find((p) => p.metadata["holdId"] === held.holdId);
    expect(pi?.paymentMethodId).toBe("pm_second");
  });

  it("a second final extra is refused before its approval is spent", async () => {
    const t = harness();
    withCard(t);
    const callOut = await placeHold(t, { refType: "booking", amountCents: 8000 });
    await placeHold(t, {
      refType: "booking",
      refId: callOut.refId,
      amountCents: 4520,
      part: "final_extra",
    });
    const bound = {
      userId: USER,
      refType: "booking" as const,
      refId: callOut.refId,
      amountCents: 1000,
    };
    const approvalId = t.auth.approve(bound);
    const redeemsBefore = t.auth.calls.filter((c) => c === "redeemApproval").length;
    await expect(
      t.h.hold({ ...bound, approvalId, part: "final_extra", idempotencyKey: key() }, meta()),
    ).rejects.toMatchObject({ code: "LIMIT_EXCEEDED" });
    expect(t.auth.calls.filter((c) => c === "redeemApproval")).toHaveLength(redeemsBefore);
  });

  it("a declined off-session charge at the job's end is CONFLICT and logged for ops, ids only (review F4)", async () => {
    const t = harness();
    withCard(t);
    const booking = await placeHold(t, { refType: "booking", amountCents: 8000 });
    t.stripe.expireAuthorisations();
    t.stripe.failNext("createPaymentIntent", "card_declined");
    await expect(
      t.h.capture(
        {
          holdId: booking.holdId,
          splits: trades({ itemsSubtotalCents: 7000, commissionCents: 560, serviceFeeCents: 250 }),
          idempotencyKey: key(),
        },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const line = t.logs
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .find((l) => l["code"] === "offsession_declined");
    expect(line).toMatchObject({ level: "error", holdId: booking.holdId });
    expect(Object.keys(line ?? {}).sort()).toEqual(
      ["code", "correlationId", "holdId", "level", "message", "service", "time"].sort(),
    );
  });
});
