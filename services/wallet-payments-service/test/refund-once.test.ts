import { describe, expect, it } from "vitest";

import { isBalanced } from "../src/ledger";
import { uuidv7 } from "../src/lib/ids";
import { handleStripeWebhook } from "../src/webhook";
import { FAKE_CONNECT_WEBHOOK_SECRET, FAKE_WEBHOOK_SECRET } from "./fake-keys";
import { harness, key, meta, placeHold, splits, USER, VENDOR, withCard } from "./helpers";
import type { Harness } from "./helpers";
import { sign } from "./sign";

/**
 * A refund, or a link payment's money given back, asked again more than 24 hours after its first
 * try is made once (D-243). Stripe forgets an idempotency key after 24 hours, and order-booking asks
 * again until it is answered, so a refund whose answer or whose write was lost would go out twice:
 * Stripe is asked first which refunds the payment already has. Stripe never refunds more than was
 * paid, so what could repeat is a part of a payment: every amount here is one.
 */

const HOUR = 3_600_000;

/** A day and an hour later: whatever Stripe remembered of the first try's key is gone. */
function nextDay(t: Harness) {
  t.advance(25 * HOUR);
  t.stripe.forgetKeys();
}

/** An order charged on a saved card (5182 cents), and its PaymentIntent. */
async function charged(t: Harness) {
  withCard(t);
  const h = await placeHold(t);
  await t.h.capture({ holdId: h.holdId, splits: splits(), idempotencyKey: key() }, meta());
  return { ...h, pi: [...t.stripe.intents.keys()].at(-1) ?? "" };
}

const SECRETS = { platform: FAKE_WEBHOOK_SECRET, connect: FAKE_CONNECT_WEBHOOK_SECRET };
async function deliver(t: Harness, id: string, object: Record<string, unknown>) {
  const body = JSON.stringify({
    id,
    type: "checkout.session.completed",
    livemode: false,
    data: { object },
  });
  const request = new Request("https://wallet.example/webhooks/stripe", {
    method: "POST",
    headers: { "stripe-signature": await sign(body, Math.floor(t.now() / 1000)) },
    body,
  });
  return handleStripeWebhook(t.deps, SECRETS, request, uuidv7());
}

/** An order paid at once by link (5182 cents): the money sits in `user_hold` until the charge. */
async function paidByLink(t: Harness, refId = uuidv7()) {
  await t.h.createPaymentLink(
    { userId: USER, refType: "order", refId, amountCents: 5182, idempotencyKey: key() },
    meta(),
  );
  const session = t.stripe.sessions.at(-1);
  if (session === undefined) throw new Error("no session");
  const pi = t.stripe.paidIntent(5182, {});
  const event = {
    id: session.id,
    payment_status: "paid",
    payment_intent: pi,
    amount_total: 5182,
    currency: "cad",
  };
  return { refId, pi, event };
}
async function heldByLink(t: Harness) {
  const link = await paidByLink(t);
  expect(await deliver(t, `evt_fake${uuidv7().slice(-12)}`, link.event)).toMatchObject({
    outcome: "held",
  });
  return { ...link, holdId: t.db.state.holds.at(-1)?.id ?? "" };
}

const back = (
  refId: string,
  amountCents: number,
  extra: { itemId?: string; reasonKind?: string } = {},
) => ({
  refType: "order" as const,
  refId,
  amountCents,
  reasonKind: "vendor_declined",
  reason: "out of stock",
  idempotencyKey: key(),
  ...extra,
});
const amounts = (t: Harness) => t.stripe.refunds.map((r) => r.amount);
const holdOf = (t: Harness, id: string) => t.db.state.holds.find((h) => h.id === id);
const errors = (t: Harness) =>
  t.logs.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l["level"] === "error");

describe("a refund asked again a day later (D-243, item 31 (a))", () => {
  it("made at Stripe, its answer lost: the late retry records that refund and sends no other", async () => {
    const t = harness();
    const { refId, holdId } = await charged(t);
    const input = back(refId, 700);
    t.stripe.loseNextAnswer("createRefund");
    await expect(t.h.refund(input, meta())).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(amounts(t)).toEqual([700]);
    expect(t.db.state.refunds).toHaveLength(0);

    nextDay(t);
    const answer = await t.h.refund(input, meta());
    expect(answer).toMatchObject({ refundedCents: 700, destination: "card" });
    expect(amounts(t)).toEqual([700]);
    expect(t.db.state.refunds.map((r) => r.amountCents)).toEqual([700]);
    expect(holdOf(t, holdId)?.refundedCents).toBe(700);
    expect(t.db.balanceOf(`vendor_payable:${VENDOR}`)).toBe(-3800 + 700);
    expect(isBalanced(t.db.allLines())).toBe(true);
    expect(t.db.eventsOf("refund.issued")).toHaveLength(1);
    // And again: the wallet's own answer.
    nextDay(t);
    expect(await t.h.refund(input, meta())).toEqual(answer);
    expect(amounts(t)).toEqual([700]);
  });

  it("our database lost after Stripe's answer: the late retry sends nothing", async () => {
    const t = harness();
    const { refId } = await charged(t);
    const input = back(refId, 700);
    const original = t.db.store.tx.bind(t.db.store);
    t.db.store.tx = (actor, work, access) =>
      access === "write" ? Promise.reject(new Error("database down")) : original(actor, work);
    await expect(t.h.refund(input, meta())).rejects.toMatchObject({ code: "UNAVAILABLE" });
    t.db.store.tx = original;
    nextDay(t);
    await t.h.refund(input, meta());
    expect(amounts(t)).toEqual([700]);
    expect(t.db.state.refunds).toHaveLength(1);
  });

  it("two refunds of the same amount on one payment are two: neither is taken for the other", async () => {
    const t = harness();
    const { refId } = await charged(t);
    const first = back(refId, 500, { itemId: uuidv7() });
    const second = back(refId, 500, { itemId: uuidv7() });
    // The first is made at Stripe and not recorded; the second is another item's.
    t.stripe.loseNextAnswer("createRefund");
    await expect(t.h.refund(first, meta())).rejects.toMatchObject({ code: "UNAVAILABLE" });
    nextDay(t);
    await t.h.refund(second, meta());
    expect(amounts(t)).toEqual([500, 500]);
    await t.h.refund(first, meta());
    expect(amounts(t)).toEqual([500, 500]);
    expect(t.db.state.refunds.map((r) => r.itemId)).toEqual([second.itemId, first.itemId]);
    // One made by staff in Stripe's dashboard is neither.
    t.stripe.dashboardRefund(t.stripe.refunds[0]?.pi ?? "", 500);
    await t.h.refund(back(refId, 500, { itemId: uuidv7() }), meta());
    expect(amounts(t)).toEqual([500, 500, 500, 500]);
  });

  it.each(["failed", "canceled"] as const)(
    "a refund Stripe made that then %s gave nothing back: it is sent again, once, within the day or after it",
    async (status) => {
      for (const late of [false, true]) {
        const t = harness();
        const { refId } = await charged(t);
        const input = back(refId, 700);
        t.stripe.loseNextAnswer("createRefund");
        await expect(t.h.refund(input, meta())).rejects.toMatchObject({ code: "UNAVAILABLE" });
        t.stripe.undoRefund(t.stripe.refunds[0]?.id ?? "", status);
        if (late) nextDay(t);
        // The second one's answer is lost too: it is found, not sent a third time.
        t.stripe.loseNextAnswer("createRefund");
        await expect(t.h.refund(input, meta())).rejects.toMatchObject({ code: "UNAVAILABLE" });
        if (late) nextDay(t);
        await t.h.refund(input, meta());
        expect(t.stripe.refunds.map((r) => [r.amount, r.status])).toEqual([
          [700, status],
          [700, "succeeded"],
        ]);
        expect(t.db.state.refunds.map((r) => r.amountCents)).toEqual([700]);
      }
    },
  );

  it.each(["unavailable", "invalid"] as const)(
    "Stripe not saying which refunds the payment has (%s): nothing is sent or recorded, and the next try makes it once",
    async (failure) => {
      const t = harness();
      const { refId } = await charged(t);
      const input = back(refId, 700);
      t.stripe.failNext("refundsOn", failure);
      await expect(t.h.refund(input, meta())).rejects.toMatchObject({ code: "UNAVAILABLE" });
      expect(t.stripe.calls).not.toContain("createRefund");
      expect(t.db.state.refunds).toEqual([]);
      // A refusal is told apart from an outage: it does not pass by itself (a key without the right).
      expect(errors(t)).toEqual(
        failure === "invalid"
          ? [expect.objectContaining({ code: "refunds_not_readable" }) as unknown]
          : [],
      );
      await t.h.refund(input, meta());
      expect(amounts(t)).toEqual([700]);
    },
  );

  it("a refund across two payments, the second failing: the late retry sends only the second", async () => {
    const t = harness();
    withCard(t);
    const refId = uuidv7();
    const order = await placeHold(t, { refId });
    await t.h.capture({ holdId: order.holdId, splits: splits(), idempotencyKey: key() }, meta());
    const extra = await placeHold(t, { refId, amountCents: 300, part: "delivery_extra" });
    const only = splits({
      itemsSubtotalCents: 0,
      commissionCents: 0,
      serviceFeeCents: 0,
      feesTaxCents: 0,
      deliveryFeeShownCents: 300,
      deliveryBookedFeeCents: 300,
    });
    await t.h.capture({ holdId: extra.holdId, splits: only, idempotencyKey: key() }, meta());
    const input = back(refId, 5182 + 200, { reasonKind: "delivery_failed" });
    const create = t.stripe.stripe.createRefund.bind(t.stripe.stripe);
    let sent = 0;
    t.stripe.stripe.createRefund = (request) => {
      sent += 1;
      if (sent === 2) t.stripe.failNext("createRefund", "unavailable");
      return create(request);
    };
    await expect(t.h.refund(input, meta())).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(amounts(t)).toEqual([5182]);
    nextDay(t);
    await t.h.refund(input, meta());
    expect(amounts(t)).toEqual([5182, 200]);
    expect(t.db.state.refunds.map((r) => r.amountCents)).toEqual([5382]);
  });

  it("the same refund found at Stripe for another amount: refused for good, nothing sent or recorded, and staff are told", async () => {
    const t = harness();
    const { refId, holdId } = await charged(t);
    const input = back(refId, 700);
    t.stripe.loseNextAnswer("createRefund");
    await expect(t.h.refund(input, meta())).rejects.toMatchObject({ code: "UNAVAILABLE" });
    const made = t.stripe.refunds[0];
    if (made !== undefined) made.amount = 600;
    nextDay(t);
    // It can never come right by itself, so order-booking is not left asking for ever (D-229).
    await expect(t.h.refund(input, meta())).rejects.toMatchObject({ code: "CONFLICT" });
    expect(amounts(t)).toEqual([600]);
    expect(t.db.state.refunds).toEqual([]);
    expect(errors(t)).toEqual([
      expect.objectContaining({ code: "refund_amount_differs", holdId }) as unknown,
    ]);
  });
});

describe("a link payment's money given back, asked again a day later (D-243, item 31 (a))", () => {
  it("a part released, its answer lost: the late retry records it and sends no other", async () => {
    const t = harness();
    const { holdId } = await heldByLink(t);
    const input = { holdId, amountCents: 1000, idempotencyKey: key() };
    t.stripe.loseNextAnswer("createRefund");
    await expect(t.h.release(input, meta())).rejects.toMatchObject({ code: "UNAVAILABLE" });
    nextDay(t);
    expect(await t.h.release(input, meta())).toEqual({ holdId, releasedCents: 1000 });
    expect(amounts(t)).toEqual([1000]);
    expect(holdOf(t, holdId)).toMatchObject({ status: "held", amountCents: 4182 });
    expect(t.db.balanceOf(`user_hold:${holdId}`)).toBe(-4182);
    expect(t.db.eventsOf("hold.released")).toHaveLength(1);
  });

  it("two releases of the same amount are two, whichever of them was lost", async () => {
    const t = harness();
    const { holdId } = await heldByLink(t);
    const first = { holdId, amountCents: 1000, idempotencyKey: key() };
    const second = { holdId, amountCents: 1000, idempotencyKey: key() };
    await t.h.release(first, meta());
    t.stripe.loseNextAnswer("createRefund");
    await expect(t.h.release(second, meta())).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(amounts(t)).toEqual([1000, 1000]);
    nextDay(t);
    await t.h.release(second, meta());
    expect(amounts(t)).toEqual([1000, 1000]);
    expect(holdOf(t, holdId)?.amountCents).toBe(3182);
    // What is left goes back whole.
    await t.h.release({ holdId, idempotencyKey: key() }, meta());
    expect(amounts(t)).toEqual([1000, 1000, 3182]);
    expect(t.db.balanceOf(`user_hold:${holdId}`)).toBe(0);
  });

  describe("one made before D-243 carries the hold's id, so nobody can tell which part it gave back", () => {
    /** $10 given back by the version before this one, its answer lost. */
    async function givenBackBefore(late: boolean) {
      const t = harness();
      const { holdId } = await heldByLink(t);
      const release = { holdId, amountCents: 1000, idempotencyKey: key() };
      t.stripe.loseNextAnswer("createRefund");
      await expect(t.h.release(release, meta())).rejects.toMatchObject({ code: "UNAVAILABLE" });
      const made = t.stripe.refunds[0];
      if (made !== undefined) made.refundId = holdId;
      if (late) nextDay(t);
      return { t, holdId, release };
    }

    it.each([false, true])(
      "the same amount is never sent beside it, and staff are told (a day later: %s)",
      async (late) => {
        const { t, holdId, release } = await givenBackBefore(late);
        await expect(t.h.release(release, meta())).rejects.toMatchObject({ code: "CONFLICT" });
        expect(amounts(t)).toEqual([1000]);
        expect(errors(t)).toEqual([
          expect.objectContaining({ code: "refund_maybe_made", holdId }) as unknown,
        ]);
        // Nor by a charge that would leave the same amount.
        const less = splits({ itemsSubtotalCents: 3000, commissionCents: 150 });
        await expect(
          t.h.capture({ holdId, splits: less, idempotencyKey: key() }, meta()),
        ).rejects.toMatchObject({ code: "CONFLICT" });
        expect(amounts(t)).toEqual([1000]);
        expect(holdOf(t, holdId)).toMatchObject({ status: "held", amountCents: 5182 });
      },
    );

    it("another amount is another part, and one that failed gave nothing back: both go out", async () => {
      const { t, holdId, release } = await givenBackBefore(true);
      await t.h.release({ holdId, amountCents: 900, idempotencyKey: key() }, meta());
      expect(amounts(t)).toEqual([1000, 900]);
      t.stripe.undoRefund(t.stripe.refunds[0]?.id ?? "", "failed");
      await t.h.release(release, meta());
      expect(amounts(t)).toEqual([1000, 900, 1000]);
    });
  });

  it("a refund before the charge, of a part: the late retry records it and sends no other", async () => {
    const t = harness();
    const { refId, holdId } = await heldByLink(t);
    const input = back(refId, 1000);
    t.stripe.loseNextAnswer("createRefund");
    await expect(t.h.refund(input, meta())).rejects.toMatchObject({ code: "UNAVAILABLE" });
    nextDay(t);
    await t.h.refund(input, meta());
    expect(amounts(t)).toEqual([1000]);
    expect(holdOf(t, holdId)?.amountCents).toBe(4182);
  });

  it("what a charge leaves of a link payment: the late retry of the charge gives it back once", async () => {
    const t = harness();
    const { holdId } = await heldByLink(t);
    // $1.05 of it already released: the rest the charge gives back is its own refund.
    await t.h.release({ holdId, amountCents: 105, idempotencyKey: key() }, meta());
    const less = splits({ itemsSubtotalCents: 3790, commissionCents: 190 });
    const input = { holdId, splits: less, idempotencyKey: key() };
    t.stripe.loseNextAnswer("createRefund");
    await expect(t.h.capture(input, meta())).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(amounts(t)).toEqual([105, 105]);
    nextDay(t);
    expect(await t.h.capture(input, meta())).toEqual({ holdId, capturedCents: 4972 });
    expect(amounts(t)).toEqual([105, 105]);
    expect(t.db.balanceOf(`user_hold:${holdId}`)).toBe(0);
    expect(isBalanced(t.db.allLines())).toBe(true);
  });

  it.each(["unavailable", "invalid"] as const)(
    "Stripe not saying which refunds the payment has (%s): nothing is sent, and it may be tried again, never refused for good",
    async (failure) => {
      const t = harness();
      const { holdId } = await heldByLink(t);
      const release = { holdId, amountCents: 1000, idempotencyKey: key() };
      t.stripe.failNext("refundsOn", failure);
      await expect(t.h.release(release, meta())).rejects.toMatchObject({ code: "UNAVAILABLE" });
      const less = splits({ itemsSubtotalCents: 3000, commissionCents: 150 });
      const capture = { holdId, splits: less, idempotencyKey: key() };
      t.stripe.failNext("refundsOn", failure);
      await expect(t.h.capture(capture, meta())).rejects.toMatchObject({ code: "UNAVAILABLE" });
      expect(t.stripe.calls).not.toContain("createRefund");
      expect(holdOf(t, holdId)).toMatchObject({ status: "held", amountCents: 5182 });
      await t.h.release(release, meta());
      expect(amounts(t)).toEqual([1000]);
    },
  );

  it("a payment sent back to the card, its answer lost: Stripe's event a day later is answered, and nothing sent again", async () => {
    const t = harness();
    const refId = uuidv7();
    const first = await paidByLink(t, refId);
    const second = { ...first.event, payment_intent: t.stripe.paidIntent(5182, {}) };
    expect(await deliver(t, "evt_fakeBACK0001", first.event)).toMatchObject({ outcome: "held" });
    // The customer paid the same link twice: the second goes back.
    t.stripe.loseNextAnswer("createRefund");
    expect(await deliver(t, "evt_fakeBACK0002", second)).toEqual({ status: 500, outcome: "retry" });
    nextDay(t);
    expect(await deliver(t, "evt_fakeBACK0002", second)).toEqual({
      status: 200,
      outcome: "sent_back",
    });
    expect(amounts(t)).toEqual([5182]);
  });
});
