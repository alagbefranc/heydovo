import { describe, expect, it } from "vitest";

import { isBalanced } from "../src/ledger";
import { uuidv7 } from "../src/lib/ids";
import { SYSTEM } from "../src/deps";
import { linkPaid } from "../src/links";
import { handleStripeWebhook } from "../src/webhook";
import { FAKE_CONNECT_WEBHOOK_SECRET, FAKE_WEBHOOK_SECRET } from "./fake-keys";
import { harness, key, meta, placeHold, splits, USER, VENDOR, withCard } from "./helpers";
import type { Harness } from "./helpers";
import { sign } from "./sign";

const SECRETS = { platform: FAKE_WEBHOOK_SECRET, connect: FAKE_CONNECT_WEBHOOK_SECRET };
let evtN = 0;

async function deliver(
  t: Harness,
  event: { type: string; object: Record<string, unknown>; id?: string; livemode?: boolean },
  options: { secret?: string; at?: number; tamper?: boolean } = {},
) {
  const body = JSON.stringify({
    id: event.id ?? `evt_fake${String(++evtN).padStart(8, "0")}`,
    type: event.type,
    livemode: event.livemode ?? false,
    data: { object: event.object },
  });
  const header = await sign(body, Math.floor((options.at ?? t.now()) / 1000), options.secret);
  const request = new Request("https://wallet.example/webhooks/stripe", {
    method: "POST",
    headers: { "stripe-signature": header },
    body: options.tamper === true ? body.replace("paid", "PAID") : body,
  });
  return handleStripeWebhook(t.deps, SECRETS, request, uuidv7());
}

async function linkFor(
  t: Harness,
  amountCents = 5182,
  part?: "order" | "delivery_extra",
  refId = uuidv7(),
) {
  const out = (await t.h.createPaymentLink(
    {
      userId: USER,
      refType: "order",
      refId,
      amountCents,
      ...(part === undefined ? {} : { part }),
      idempotencyKey: key(),
    },
    meta(),
  )) as { url: string; expiresAt: string };
  const session = t.stripe.sessions.at(-1);
  if (session === undefined) throw new Error("no session");
  return { ...out, refId, session };
}

const completed = (session: { id: string; amount: number }, pi = "pi_fakePAID0001") => ({
  type: "checkout.session.completed",
  object: {
    id: session.id,
    payment_status: "paid",
    payment_intent: pi,
    amount_total: session.amount,
    currency: "cad",
  },
});

describe("pay by link (D-076): Checkout Session, held when Stripe says paid", () => {
  it("a lost database after Stripe made the session: a later retry with the same key still gets a link", async () => {
    const t = harness();
    const input = {
      userId: USER,
      refType: "order" as const,
      refId: uuidv7(),
      amountCents: 5182,
      idempotencyKey: key(),
    };
    // The key lookup and the link lookup succeed; the write transaction after Stripe fails.
    const original = t.db.store.tx.bind(t.db.store);
    let n = 0;
    t.db.store.tx = (actor, work, access) =>
      ++n === 3 ? Promise.reject(new Error("db down")) : original(actor, work, access);
    await expect(t.h.createPaymentLink(input, meta())).rejects.toMatchObject({
      code: "UNAVAILABLE",
    });
    t.db.store.tx = original;
    t.advance(60_000);
    const out = (await t.h.createPaymentLink(input, meta())) as { url: string; expiresAt: string };
    expect(Date.parse(out.expiresAt) - t.now()).toBe(31 * 60_000);
    expect(t.db.state.links).toHaveLength(1);
  });

  it("Stripe returns the customer to secure-pages under its /l base path", async () => {
    const { session } = await linkFor(harness());
    expect(session).toMatchObject({
      successUrl: "https://heydovo.com/l/paid",
      cancelUrl: "https://heydovo.com/l/pay-cancelled",
    });
  });

  it("a verified completed session becomes a hold: clearing to user_hold, payment.succeeded, hold.created", async () => {
    const t = harness();
    const a = await linkFor(t);
    expect(await deliver(t, completed(a.session, t.stripe.paidIntent(5182, {})))).toEqual({
      status: 200,
      outcome: "held",
    });
    const [hold] = t.db.state.holds;
    expect(hold).toMatchObject({ kind: "link", status: "held", amountCents: 5182 });
    expect(t.db.balanceOf(`user_hold:${hold?.id ?? ""}`)).toBe(-5182);
    expect(t.db.eventsOf("payment.succeeded")[0]?.data).toMatchObject({
      method: "link",
      amountCents: 5182,
    });
    // Charged at fulfilment for less: the rest goes back to the card, user_hold ends at zero.
    await t.h.capture(
      {
        holdId: hold?.id,
        splits: splits({ itemsSubtotalCents: 3000, commissionCents: 150 }),
        idempotencyKey: key(),
      },
      meta(),
    );
    expect(t.stripe.refunds.map((r) => r.amount)).toEqual([1000]);
    expect(t.db.balanceOf(`user_hold:${hold?.id ?? ""}`)).toBe(0);
    expect(isBalanced(t.db.allLines())).toBe(true);
    await expect(
      t.h.createPaymentLink(
        {
          userId: USER,
          refType: "order",
          refId: a.refId,
          amountCents: 5182,
          idempotencyKey: key(),
        },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "LIMIT_EXCEEDED" });
  });

  it("replays, forgeries, stale or tampered events and the wrong mode move nothing", async () => {
    const t = harness();
    const a = await linkFor(t);
    const event = { ...completed(a.session), id: "evt_fakeREPLAY01" };
    expect((await deliver(t, event, { secret: "whsec_someone_else" })).status).toBe(400);
    expect((await deliver(t, event, { at: t.now() - 301_000 })).status).toBe(400);
    expect((await deliver(t, event, { tamper: true })).status).toBe(400);
    expect(await deliver(t, { ...event, livemode: true })).toEqual({
      status: 200,
      outcome: "wrong_mode",
    });
    expect(t.db.state.holds).toHaveLength(0);
    expect((await deliver(t, event)).outcome).toBe("held");
    expect((await deliver(t, event)).outcome).toBe("duplicate");
    // The same payment under another event id (Stripe's async success): still one hold.
    expect(
      (
        await deliver(t, {
          ...event,
          id: "evt_fakeREPLAY02",
          type: "checkout.session.async_payment_succeeded",
        })
      ).outcome,
    ).toBe("ignored");
    expect(t.db.state.holds).toHaveLength(1);
    expect(t.db.state.posts).toHaveLength(1);
  });

  it("an amount that is not the link's goes straight back to the card; unpaid or unknown sessions are ignored", async () => {
    const t = harness();
    const a = await linkFor(t);
    const wrong = t.stripe.paidIntent(1, {});
    expect((await deliver(t, completed({ id: a.session.id, amount: 1 }, wrong))).outcome).toBe(
      "sent_back",
    );
    expect(t.stripe.refunds).toEqual([expect.objectContaining({ pi: wrong, amount: 1 })]);
    expect(
      (
        await deliver(t, {
          ...completed(a.session),
          object: { ...completed(a.session).object, payment_status: "unpaid" },
        })
      ).outcome,
    ).toBe("ignored");
    expect((await deliver(t, completed({ id: "cs_test_unknown01", amount: 5182 }))).outcome).toBe(
      "ignored",
    );
    expect(t.db.state.holds).toHaveLength(0);
  });

  it("the pay page: only this user's link; a fresh session once expired; refused once paid", async () => {
    const t = harness();
    const a = await linkFor(t);
    const ask = (userId = USER) =>
      t.h.getCheckoutUrl(
        { userId, refType: "order", refId: a.refId, idempotencyKey: key() },
        meta(),
      );
    expect(await ask()).toMatchObject({ url: a.url });
    await expect(ask(uuidv7())).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      t.h.getCheckoutUrl(
        { userId: USER, refType: "order", refId: uuidv7(), idempotencyKey: key() },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    t.advance(40 * 60_000);
    const fresh = (await ask()) as { url: string };
    expect(fresh.url).not.toBe(a.url);
    const latest = t.stripe.sessions.at(-1);
    if (latest === undefined) throw new Error("no session");
    expect((await deliver(t, completed(latest, t.stripe.paidIntent(5182, {})))).outcome).toBe(
      "held",
    );
    // The old session paid too (both were open at Stripe): that money goes back, never kept.
    const late = t.stripe.paidIntent(5182, {});
    expect((await deliver(t, completed(a.session, late))).outcome).toBe("sent_back");
    expect(t.stripe.refunds).toEqual([expect.objectContaining({ pi: late, amount: 5182 })]);
    expect(t.db.state.holds).toHaveLength(1);
    await expect(ask()).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("a release or refund before the charge sends the link's money back to the card", async () => {
    const t = harness();
    const a = await linkFor(t);
    const pi = t.stripe.paidIntent(5182, {});
    await deliver(t, completed(a.session, pi));
    const holdId = t.db.state.holds[0]?.id ?? "";
    await t.h.release({ holdId, amountCents: 182, idempotencyKey: key() }, meta());
    await t.h.refund(
      {
        refType: "order",
        refId: a.refId,
        amountCents: 5000,
        reasonKind: "customer_cancelled",
        reason: "cancelled",
        idempotencyKey: key(),
      },
      meta(),
    );
    expect(t.stripe.refunds.map((r) => r.amount)).toEqual([182, 5000]);
    expect(t.db.balanceOf(`user_hold:${holdId}`)).toBe(0);
    expect(t.db.state.holds[0]?.status).toBe("released");
  });
});

describe("links replaced, raced or failed (review Medium 4, 5, 6)", () => {
  it("a new amount closes the old link at Stripe and here; a late payment on it goes back", async () => {
    const t = harness();
    const a = await linkFor(t, 5000);
    const b = (await t.h.createPaymentLink(
      { userId: USER, refType: "order", refId: a.refId, amountCents: 6000, idempotencyKey: key() },
      meta(),
    )) as { url: string };
    expect(b.url).not.toBe(a.url);
    expect(t.stripe.sessions.find((x) => x.id === a.session.id)?.expired).toBe(true);
    const late = t.stripe.paidIntent(5000, {});
    expect((await deliver(t, completed(a.session, late))).outcome).toBe("sent_back");
    expect(t.db.state.holds).toHaveLength(0);
  });

  it("a payment whose fate turns to send-back inside the transaction is retried, never marked handled", async () => {
    const t = harness();
    const a = await linkFor(t);
    await deliver(t, completed(a.session, t.stripe.paidIntent(5182, {})));
    const second = t.stripe.paidIntent(5182, {});
    await expect(
      t.deps.store.tx(SYSTEM, (tx) =>
        linkPaid(
          tx,
          t.deps,
          { sessionId: a.session.id, paymentIntentId: second, amountCents: 5182 },
          uuidv7(),
        ),
      ),
    ).rejects.toThrow();
  });

  it("a failed delayed link payment publishes payment.failed; a bank change on a payout account publishes payout_account.changed", async () => {
    const t = harness();
    const a = await linkFor(t);
    const failed = {
      type: "checkout.session.async_payment_failed",
      object: { id: a.session.id },
    };
    expect((await deliver(t, failed)).outcome).toBe("failed");
    expect(t.db.eventsOf("payment.failed")[0]?.data).toMatchObject({
      refId: a.refId,
      amountCents: 5182,
      method: "link",
    });
    t.db.seed.connect(VENDOR, "acct_fakeVENDOR01");
    const bank = {
      type: "account.external_account.updated",
      object: { id: "ba_fakeBANK0001", object: "bank_account", account: "acct_fakeVENDOR01" },
    };
    expect((await deliver(t, bank)).outcome).toBe("payout_account_changed");
    expect(t.db.eventsOf("payout_account.changed")[0]?.data).toMatchObject({ vendorId: VENDOR });
    expect(
      (await deliver(t, { ...bank, object: { ...bank.object, account: "acct_fakeSTRANGER" } }))
        .outcome,
    ).toBe("ignored");
  });
});

describe("card testing on our pay page (D-152, reviews M1 and M2)", () => {
  // The real five declines and Stripe's cancel: test/integration/stripe.test.ts. Here, the order
  // of the steps when Stripe cannot be reached (the fake refuses every link PaymentIntent call).
  it("counts under the link's lock, closes it at the 5th, and retries the cancel until Stripe answers", async () => {
    const t = harness();
    const link = {
      id: uuidv7(),
      holdId: uuidv7(),
      userId: USER,
      refType: "order" as const,
      refId: uuidv7(),
      part: "order" as const,
      amountCents: 5182,
      paymentIntentId: "pi_fakeDeclines01",
      holdKind: "link_auth" as const,
      failedAttempts: 3,
      url: "https://heydovo.com/l/" + "A".repeat(43),
      status: "open" as const,
      expiresAt: new Date(t.now() + 30 * 60_000),
      createdAt: new Date(t.now()),
    };
    await t.db.store.tx(SYSTEM, async (tx) => tx.insertLink(link));
    const decline = (id: string) =>
      deliver(t, {
        id,
        type: "payment_intent.payment_failed",
        object: { id: link.paymentIntentId, metadata: { purpose: "order_link" } },
      });
    // Two declines at once: each counted, the 5th closes the link, nothing cancelled early.
    const [fourth, fifth] = await Promise.all([
      decline("evt_fakeDecline04"),
      decline("evt_fakeDecline05"),
    ]);
    expect(fourth).toEqual({ status: 200, outcome: "counted" });
    expect(fifth).toEqual({ status: 500, outcome: "retry" });
    expect(t.db.state.links[0]).toMatchObject({ status: "expired", failedAttempts: 5 });
    expect(t.db.eventsOf("payment.failed")[0]?.data).toMatchObject({
      reasonCode: "too_many_declines",
    });
    // Redelivered (a duplicate now): the cancel is tried again, not skipped; the 4th's is a no-op.
    expect(await decline("evt_fakeDecline05")).toEqual({ status: 500, outcome: "retry" });
    expect(await decline("evt_fakeDecline04")).toEqual({ status: 500, outcome: "retry" });
    expect(t.db.eventsOf("payment.failed")).toHaveLength(1);
  });
});

describe("saved cards (the Vault): saved only from a verified Stripe event, and only while the Vault may change (D-156 item 12)", () => {
  // A real SetupIntent's event saving the card, a freeze and a reset refusing it, and the 10-card
  // cap: test/integration (D-126). What the real run cannot reach stays here: a card that is not
  // the customer's, auth-security or Stripe failing mid-way, a redelivery after the state changed,
  // and two events racing for the last place.
  const CUSTOMER = "cus_fakeVAULT001";
  const BEGAN = "2026-12-03T11:59:00.000Z";

  const OURS = { purpose: "vault_card", user_id: USER, setup_began_at: BEGAN };

  /** A SetupIntent's event; `metadata: null` is one with none of ours. */
  function setupEvent(
    t: Harness,
    pm: string,
    options: { metadata?: Record<string, string> | null; id?: string } = {},
  ) {
    const metadata = options.metadata === undefined ? OURS : options.metadata;
    const id = options.id;
    t.db.state.customers.set(USER, CUSTOMER);
    if (!t.stripe.paymentMethods.has(pm)) {
      t.stripe.paymentMethods.set(pm, {
        customerId: CUSTOMER,
        brand: "visa",
        last4: "4242",
        expMonth: 4,
        expYear: 2030,
      });
    }
    return {
      type: "setup_intent.succeeded",
      ...(id === undefined ? {} : { id }),
      object: {
        id: `seti_fake${pm.slice(-6)}`,
        customer: CUSTOMER,
        payment_method: pm,
        ...(metadata === null ? {} : { metadata }),
      },
    };
  }

  /** Nine or ten saved cards already (D-156 item 7: at most 10). */
  function savedCards(t: Harness, count: number) {
    for (let i = 0; i < count; i++) {
      t.db.state.cards.push({
        id: uuidv7(),
        userId: USER,
        paymentMethodId: `pm_fakeSAVED${String(i).padStart(2, "0")}`,
        brand: "visa",
        last4: "4242",
        expMonth: 4,
        expYear: 2030,
        isDefault: i === 0,
        createdAt: new Date(t.now() - 1000 * (count - i)),
      });
    }
  }

  /** Records, in order, each event row written and each lock taken inside the store's transactions. */
  function traceTx(t: Harness): string[] {
    const order: string[] = [];
    const inner = t.deps.store;
    t.deps.store = {
      tx: (actor, work, access) =>
        inner.tx(
          actor,
          (tx) =>
            work({
              ...tx,
              recordStripeEvent: (id, type) => {
                order.push("event");
                return tx.recordStripeEvent(id, type);
              },
              lockKey: (method, k) => {
                order.push(`lock:${method}`);
                return tx.lockKey(method, k);
              },
            }),
          access,
        ),
    };
    return order;
  }

  /** A saved card's payment method as Stripe now has it: on another customer, or on none. */
  function movePaymentMethod(t: Harness, pm: string, customerId: string | undefined) {
    t.stripe.paymentMethods.set(pm, {
      customerId,
      brand: "visa",
      last4: "4242",
      expMonth: 4,
      expYear: 2030,
    });
  }

  it("setup_intent.succeeded for a card that is not this customer's saves nothing and asks no one", async () => {
    const t = harness();
    const event = setupEvent(t, "pm_fakeOTHER001");
    t.stripe.paymentMethods.set("pm_fakeOTHER001", {
      customerId: "cus_fakeSOMEONE1",
      brand: "visa",
      last4: "1111",
      expMonth: 4,
      expYear: 2030,
    });
    expect((await deliver(t, event)).outcome).toBe("ignored");
    expect(t.db.state.cards).toEqual([]);
    expect(t.auth.calls).toEqual([]);
    expect(t.stripe.detached).toEqual([]);
  });

  it("a SetupIntent the Vault did not start (no metadata of ours, or another user's) saves nothing and detaches nothing", async () => {
    const t = harness();
    for (const metadata of [
      null,
      { ...OURS, purpose: "something_else" },
      { ...OURS, user_id: "0193a000-0000-7000-8000-000000000102" },
      { ...OURS, setup_began_at: "yesterday" },
    ]) {
      expect((await deliver(t, setupEvent(t, "pm_fakeNOTOURS1", { metadata }))).outcome).toBe(
        "ignored",
      );
    }
    expect(t.db.state.cards).toEqual([]);
    expect(t.auth.calls).toEqual([]);
    expect(t.stripe.detached).toEqual([]);
  });

  it("asks auth-security with the user and when the setup began; saves the card only when the Vault may change", async () => {
    const t = harness();
    expect(await deliver(t, setupEvent(t, "pm_fakeSAVEME01"))).toEqual({
      status: 200,
      outcome: "card_saved",
    });
    expect(t.auth.changeQueries).toEqual([{ userId: USER, since: BEGAN }]);
    expect(t.db.state.cards).toEqual([
      expect.objectContaining({
        userId: USER,
        paymentMethodId: "pm_fakeSAVEME01",
        isDefault: true,
      }),
    ]);
  });

  it("auth-security cannot answer: 500 so Stripe redelivers, nothing saved, nothing detached; the redelivery saves it", async () => {
    const t = harness();
    t.auth.setMayChange("down");
    const ours = setupEvent(t, "pm_fakeLATER001", { id: "evt_fakeSETUPDOWN" });
    expect(await deliver(t, ours)).toEqual({ status: 500, outcome: "retry" });
    expect(t.db.state.cards).toEqual([]);
    expect(t.stripe.detached).toEqual([]);
    t.auth.setMayChange(true);
    expect(await deliver(t, ours)).toEqual({ status: 200, outcome: "card_saved" });
  });

  it("the Vault may not change: no card, the payment method detached at Stripe; Stripe failing to detach is a 500, retried on redelivery", async () => {
    const t = harness();
    t.auth.setMayChange(false);
    const ours = setupEvent(t, "pm_fakeREFUSE01", { id: "evt_fakeSETUPREFUSE" });
    t.stripe.failNext("detachPaymentMethod", "unavailable");
    expect(await deliver(t, ours)).toEqual({ status: 500, outcome: "retry" });
    expect(t.stripe.detached).toEqual([]);
    expect(await deliver(t, ours)).toEqual({ status: 200, outcome: "card_refused" });
    expect(t.stripe.detached).toEqual(["pm_fakeREFUSE01"]);
    expect(t.db.state.cards).toEqual([]);
    // Once detached it is no customer's card: a further redelivery is ignored, nothing asked.
    const asked = t.auth.changeQueries.length;
    expect(await deliver(t, ours)).toEqual({ status: 200, outcome: "ignored" });
    expect(t.auth.changeQueries).toHaveLength(asked);
    expect(t.stripe.detached).toEqual(["pm_fakeREFUSE01"]);
  });

  it("a refusal whose detach Stripe made but whose answer was lost: read back, the refusal recorded", async () => {
    const t = harness();
    t.auth.setMayChange(false);
    t.stripe.loseNextAnswer("detachPaymentMethod");
    expect(await deliver(t, setupEvent(t, "pm_fakeLOSTANS1"))).toEqual({
      status: 200,
      outcome: "card_refused",
    });
    expect(t.stripe.detached).toEqual(["pm_fakeLOSTANS1"]);
    expect(t.db.state.cards).toEqual([]);
  });

  it("the same card saved by another delivery of the event while auth-security was asked: never detached, a duplicate", async () => {
    const t = harness();
    t.auth.setMayChange(false);
    t.auth.onMayChange(() => {
      t.db.state.cards.push({
        id: uuidv7(),
        userId: USER,
        paymentMethodId: "pm_fakeSAVEDBY1",
        brand: "visa",
        last4: "4242",
        expMonth: 4,
        expYear: 2030,
        isDefault: true,
        createdAt: new Date(t.now()),
      });
    });
    expect(await deliver(t, setupEvent(t, "pm_fakeSAVEDBY1"))).toEqual({
      status: 200,
      outcome: "duplicate",
    });
    expect(t.stripe.detached).toEqual([]);
    expect(t.db.state.cards).toHaveLength(1);
  });

  it("the same card saved by another delivery just after the refusal read the cards again: the refusal's transaction removes that row, whose payment method it detached", async () => {
    const t = harness();
    const event = setupEvent(t, "pm_fakeLATESAV1", { id: "evt_fakeLATESAVE" });
    t.auth.setMayChange(false);
    // Delivery A is told the Vault may change and saves the card while delivery B detaches.
    const inner = t.deps.stripe;
    let saved: unknown;
    t.deps.stripe = {
      ...inner,
      detachPaymentMethod: async (id, idempotencyKey) => {
        if (saved === undefined) {
          t.auth.setMayChange(true);
          saved = await deliver(t, event);
        }
        return inner.detachPaymentMethod(id, idempotencyKey);
      },
    };
    expect(await deliver(t, event)).toEqual({ status: 200, outcome: "duplicate" });
    expect(saved).toEqual({ status: 200, outcome: "card_saved" });
    expect(t.stripe.detached).toEqual(["pm_fakeLATESAV1"]);
    expect(t.db.state.cards).toEqual([]);
  });

  it("a refusal and a save each record the event before taking the cards lock (one order, so two deliveries of one event never wait on each other)", async () => {
    for (const mayChange of [false, true]) {
      const t = harness();
      t.auth.setMayChange(mayChange);
      const order = traceTx(t);
      const outcome = (await deliver(t, setupEvent(t, "pm_fakeORDER001"))).outcome;
      expect(outcome).toBe(mayChange ? "card_saved" : "card_refused");
      expect(order.indexOf("lock:vault:cards")).toBeGreaterThan(order.indexOf("event"));
      expect(order.indexOf("event")).toBeGreaterThanOrEqual(0);
    }
  });

  it("a saved card whose payment method Stripe has detached (a refusal whose transaction failed after its detach): the event's redelivery removes that row, and the default moves", async () => {
    const t = harness();
    savedCards(t, 3);
    movePaymentMethod(t, "pm_fakeSAVED00", undefined);
    const order = traceTx(t);
    expect(await deliver(t, setupEvent(t, "pm_fakeSAVED00"))).toEqual({
      status: 200,
      outcome: "ignored",
    });
    // The oldest card left becomes the default.
    expect(t.db.state.cards.map((c) => [c.paymentMethodId, c.isDefault])).toEqual([
      ["pm_fakeSAVED01", true],
      ["pm_fakeSAVED02", false],
    ]);
    expect(t.auth.calls).toEqual([]);
    // This path takes only the cards lock and records no event (so no lock-order cycle with it).
    expect(order).toEqual(["lock:vault:cards"]);
  });

  it("a detached payment method removes no row when the event's customer is not the metadata's user's", async () => {
    const t = harness();
    savedCards(t, 2);
    const event = setupEvent(t, "pm_fakeSAVED00");
    // The customer in the event belongs to someone else; the metadata's user has another customer.
    t.db.state.customers.set(USER, "cus_fakeVAULT002");
    t.db.state.customers.set("0193a000-0000-7000-8000-000000000102", CUSTOMER);
    movePaymentMethod(t, "pm_fakeSAVED00", undefined);
    expect(await deliver(t, event)).toEqual({ status: 200, outcome: "ignored" });
    expect(t.db.state.cards.map((c) => c.paymentMethodId)).toEqual([
      "pm_fakeSAVED00",
      "pm_fakeSAVED01",
    ]);
    expect(t.stripe.detached).toEqual([]);
  });

  it("a payment method now on another customer removes no row of this customer's that names it", async () => {
    const t = harness();
    savedCards(t, 2);
    const event = setupEvent(t, "pm_fakeSAVED00");
    movePaymentMethod(t, "pm_fakeSAVED00", "cus_fakeSOMEONE1");
    expect(await deliver(t, event)).toEqual({ status: 200, outcome: "ignored" });
    expect(t.db.state.cards.map((c) => [c.paymentMethodId, c.isDefault])).toEqual([
      ["pm_fakeSAVED00", true],
      ["pm_fakeSAVED01", false],
    ]);
    expect(t.stripe.detached).toEqual([]);
  });

  it("a dead row's removal failing is a 500 (Stripe redelivers) and leaves the row as it was", async () => {
    const t = harness();
    savedCards(t, 2);
    const event = setupEvent(t, "pm_fakeSAVED00");
    movePaymentMethod(t, "pm_fakeSAVED00", undefined);
    const inner = t.deps.store;
    t.deps.store = {
      tx: (actor, work, access) =>
        inner.tx(
          actor,
          (tx) =>
            work({
              ...tx,
              deleteCard: async (id) => {
                await tx.deleteCard(id);
                throw new Error("connection lost");
              },
            }),
          access,
        ),
    };
    expect(await deliver(t, event)).toEqual({ status: 500, outcome: "retry" });
    expect(t.db.state.cards.map((c) => [c.paymentMethodId, c.isDefault])).toEqual([
      ["pm_fakeSAVED00", true],
      ["pm_fakeSAVED01", false],
    ]);
    // Logged for operations by its reason alone: no payment method, customer or user named.
    const logs = t.logs.join("\n");
    expect(logs).toContain('"reason":"dead_card_removal"');
    for (const id of ["pm_fakeSAVED00", CUSTOMER, USER]) expect(logs).not.toContain(id);
    // Redelivered once the database answers: the row goes and the default moves.
    t.deps.store = inner;
    expect(await deliver(t, event)).toEqual({ status: 200, outcome: "ignored" });
    expect(t.db.state.cards.map((c) => [c.paymentMethodId, c.isDefault])).toEqual([
      ["pm_fakeSAVED01", true],
    ]);
  });

  it("a refusal's detach whose 500 Stripe keeps for its key (24 hours): the redelivery tries under a new key and refuses the card", async () => {
    const t = harness();
    t.auth.setMayChange(false);
    const ours = setupEvent(t, "pm_fakeKEPT5001", { id: "evt_fakeKEPT500" });
    t.stripe.failNextAndKeep("detachPaymentMethod");
    expect(await deliver(t, ours)).toEqual({ status: 500, outcome: "retry" });
    expect(await deliver(t, ours)).toEqual({ status: 200, outcome: "card_refused" });
    expect(t.stripe.detached).toEqual(["pm_fakeKEPT5001"]);
    expect(t.db.state.cards).toEqual([]);
  });

  it("an event for a card already saved, redelivered after a freeze, is a duplicate: the saved card is never detached", async () => {
    const t = harness();
    const ours = setupEvent(t, "pm_fakeKEEP0001", { id: "evt_fakeSETUPKEEP" });
    expect((await deliver(t, ours)).outcome).toBe("card_saved");
    t.auth.setMayChange(false);
    expect(await deliver(t, ours)).toEqual({ status: 200, outcome: "duplicate" });
    expect(t.stripe.detached).toEqual([]);
    expect(t.db.state.cards).toHaveLength(1);
  });

  it("ten cards already: no 11th, detached at Stripe (two setups started together cannot pass the cap)", async () => {
    const t = harness();
    savedCards(t, 10);
    expect(await deliver(t, setupEvent(t, "pm_fakeELEVEN01"))).toEqual({
      status: 200,
      outcome: "card_refused",
    });
    expect(t.stripe.detached).toEqual(["pm_fakeELEVEN01"]);
    expect(t.db.state.cards).toHaveLength(10);
  });

  it("two events racing for the 10th place: one saved; the other rolls back with a 500 and its redelivery detaches it", async () => {
    const t = harness();
    savedCards(t, 9);
    const ea = setupEvent(t, "pm_fakeRACEA001", { id: "evt_fakeRACEA" });
    const eb = setupEvent(t, "pm_fakeRACEB001", { id: "evt_fakeRACEB" });
    // Both have read nine cards and asked auth-security before either transaction runs.
    t.auth.holdMayChangeUntil(2);
    const answers = await Promise.all([deliver(t, ea), deliver(t, eb)]);
    expect(answers.map((r) => r.outcome).sort()).toEqual(["card_saved", "retry"]);
    expect(t.db.state.cards).toHaveLength(10);
    expect(t.stripe.detached).toEqual([]);
    const lost = answers[0].outcome === "retry" ? ea : eb;
    expect(await deliver(t, lost)).toEqual({ status: 200, outcome: "card_refused" });
    expect(t.stripe.detached).toEqual([lost.object.payment_method]);
    expect(t.db.state.cards).toHaveLength(10);
  });
});

describe("chargebacks (§21; D-059, D-088 item 2, D-089)", () => {
  async function disputed(t: Harness, disputeId = "dp_fakeDISPUTE1") {
    withCard(t);
    const s = splits({ itemsSubtotalCents: 20000, commissionCents: 1000 });
    const total = 20000 + 250 + 133 + 799;
    const { holdId, refId } = await placeHold(t, { amountCents: total });
    await t.h.capture({ holdId, splits: s, idempotencyKey: key() }, meta());
    const pi = t.db.state.holds[0]?.stripePaymentIntentId ?? "";
    const dispute = {
      type: "charge.dispute.created",
      id: "evt_fakeDISPUTE1",
      object: {
        id: disputeId,
        payment_intent: pi,
        amount: total,
        currency: "cad",
        evidence_details: { due_by: Math.floor(t.now() / 1000) + 7 * 86_400 },
      },
    };
    expect((await deliver(t, dispute)).outcome).toBe("opened");
    const caseId = (t.db.eventsOf("chargeback.opened")[0]?.data as { caseId: string }).caseId;
    return { refId, total, caseId, dispute };
  }

  it("opens the case once: the reserve, the points earned taken back, chargeback.opened", async () => {
    const t = harness();
    const { total, caseId, dispute } = await disputed(t);
    expect((await deliver(t, { ...dispute, id: "evt_fakeDISPUTE2" })).outcome).toBe("ignored");
    expect(t.db.balanceOf("chargeback_reserve")).toBe(total);
    expect(await t.h.pointsOf(USER)).toEqual({ available: 0, arriving: 0 });
    expect(await t.h.getChargebackCase({ caseId }, meta())).toMatchObject({
      status: "open",
      amountCents: total,
      reservedCents: total,
    });
    expect(isBalanced(t.db.allLines())).toBe(true);
  });

  it("a dispute closed with any other status releases the reserve; a close before the open is retried; an unreadable dispute is logged for finance", async () => {
    const t = harness();
    const { caseId } = await disputed(t);
    const closed = {
      type: "charge.dispute.closed",
      object: { id: "dp_fakeDISPUTE1", status: "warning_closed" },
    };
    expect((await deliver(t, closed)).outcome).toBe("closed");
    expect(t.db.balanceOf("chargeback_reserve")).toBe(0);
    expect(t.db.balanceOf("chargeback_loss")).toBe(0);
    expect(await t.h.getChargebackCase({ caseId }, meta())).toMatchObject({ status: "won" });

    const u = harness();
    withCard(u);
    const { holdId } = await placeHold(u, { amountCents: 5182 });
    await u.h.capture({ holdId, splits: splits(), idempotencyKey: key() }, meta());
    const pi = u.db.state.holds[0]?.stripePaymentIntentId ?? "";
    const early = {
      type: "charge.dispute.closed",
      object: { id: "dp_fakeEARLY001", status: "lost", payment_intent: pi },
    };
    expect(await deliver(u, early)).toEqual({ status: 500, outcome: "retry" });
    const unreadable = {
      type: "charge.dispute.created",
      object: { id: "dp_fakeODD00001", payment_intent: pi, amount: 5182, currency: "usd" },
    };
    expect((await deliver(u, unreadable)).outcome).toBe("unreadable");
    expect(u.logs.some((l) => l.includes('"level":"error"') && l.includes("unreadable"))).toBe(
      true,
    );
  });

  it("Stripe's dispute ids: du_ (current) and dp_ (older) both open and close a case; another prefix is unreadable", async () => {
    for (const id of ["du_fakeDISPUTE1", "dp_fakeDISPUTE1"]) {
      const t = harness();
      await disputed(t, id);
      const closed = { type: "charge.dispute.closed", object: { id, status: "lost" } };
      expect((await deliver(t, closed)).outcome).toBe("closed");
    }
    const u = harness();
    withCard(u);
    const { holdId } = await placeHold(u, { amountCents: 5182 });
    await u.h.capture({ holdId, splits: splits(), idempotencyKey: key() }, meta());
    const pi = u.db.state.holds[0]?.stripePaymentIntentId ?? "";
    const odd = {
      type: "charge.dispute.created",
      object: {
        id: "ch_fakeDISPUTE1",
        payment_intent: pi,
        amount: 5182,
        currency: "cad",
        evidence_details: { due_by: Math.floor(u.now() / 1000) + 7 * 86_400 },
      },
    };
    expect((await deliver(u, odd)).outcome).toBe("unreadable");
  });

  it("won releases the reserve; lost books the loss; each once", async () => {
    for (const outcome of ["won", "lost"] as const) {
      const t = harness();
      const { total, caseId } = await disputed(t);
      const closed = {
        type: "charge.dispute.closed",
        object: { id: "dp_fakeDISPUTE1", status: outcome },
      };
      expect((await deliver(t, closed)).outcome).toBe("closed");
      expect((await deliver(t, closed)).outcome).toBe("ignored");
      expect(t.db.balanceOf("chargeback_reserve")).toBe(0);
      expect(t.db.balanceOf("chargeback_loss")).toBe(outcome === "lost" ? total : 0);
      expect(await t.h.getChargebackCase({ caseId }, meta())).toMatchObject({
        status: outcome,
        reservedCents: 0,
      });
      expect(isBalanced(t.db.allLines())).toBe(true);
    }
  });
});
