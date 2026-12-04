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
  it("makes one Checkout Session per ref and part, 31 minutes, metadata naming the order", async () => {
    const t = harness();
    const a = await linkFor(t);
    expect(a.url.startsWith("https://checkout.stripe.com/")).toBe(true);
    expect(Date.parse(a.expiresAt) - t.now()).toBe(31 * 60_000);
    expect(a.session.metadata).toMatchObject({
      purpose: "order_link",
      refId: a.refId,
      userId: USER,
      part: "order",
    });
    // Asked again (another key) while it is live: the same link, no new session.
    const again = (await t.h.createPaymentLink(
      { userId: USER, refType: "order", refId: a.refId, amountCents: 5182, idempotencyKey: key() },
      meta(),
    )) as { url: string };
    expect(again.url).toBe(a.url);
    expect(t.stripe.sessions).toHaveLength(1);
    await linkFor(t, 300, "delivery_extra", a.refId);
    expect(t.stripe.sessions).toHaveLength(2);
  });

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

describe("saved cards (the Vault): saved only from a verified Stripe event", () => {
  it("setup_intent.succeeded saves the card's brand, last 4 and expiry, the first as default", async () => {
    const t = harness();
    t.db.state.customers.set(USER, "cus_fakeVAULT001");
    t.stripe.paymentMethods.set("pm_fakeVISA0001", {
      customerId: "cus_fakeVAULT001",
      brand: "visa",
      last4: "4242",
      expMonth: 4,
      expYear: 2030,
    });
    t.stripe.paymentMethods.set("pm_fakeOTHER001", {
      customerId: "cus_fakeSOMEONE1",
      brand: "visa",
      last4: "1111",
      expMonth: 4,
      expYear: 2030,
    });
    expect(
      (
        await deliver(t, {
          type: "setup_intent.succeeded",
          object: { customer: "cus_fakeVAULT001", payment_method: "pm_fakeVISA0001" },
        })
      ).outcome,
    ).toBe("card_saved");
    // A payment method that is not this customer's: never saved.
    expect(
      (
        await deliver(t, {
          type: "setup_intent.succeeded",
          object: { customer: "cus_fakeVAULT001", payment_method: "pm_fakeOTHER001" },
        })
      ).outcome,
    ).toBe("ignored");
    expect(t.db.state.cards).toEqual([
      expect.objectContaining({ userId: USER, brand: "visa", last4: "4242", isDefault: true }),
    ]);
  });
});

describe("chargebacks (§21; D-059, D-088 item 2, D-089)", () => {
  async function disputed(t: Harness) {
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
        id: "dp_fakeDISPUTE1",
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

  it("evidence goes to Stripe only with two different staff approvals bound to the case", async () => {
    const t = harness();
    const { caseId } = await disputed(t);
    const bound = {
      action: "chargeback_evidence" as const,
      refType: "chargeback" as const,
      refId: caseId,
    };
    const input = (approvalIds: string[]) => ({
      caseId,
      evidenceKeys: ["evidence/receipt.pdf"],
      approvalIds,
      idempotencyKey: key(),
    });
    await expect(
      t.h.submitChargebackEvidence(input([t.auth.staffApprove("s1", bound)]), meta()),
    ).rejects.toMatchObject({ code: "STAFF_APPROVAL_REQUIRED" });
    await expect(
      t.h.submitChargebackEvidence(
        input([
          t.auth.staffApprove("s1", bound),
          t.auth.staffApprove("s2", { ...bound, refId: uuidv7() }),
        ]),
        meta(),
      ),
    ).rejects.toMatchObject({ code: "APPROVAL_INVALID" });
    expect(t.stripe.evidence).toHaveLength(0);
    expect(
      await t.h.submitChargebackEvidence(
        input([t.auth.staffApprove("s1", bound), t.auth.staffApprove("s2", bound)]),
        meta(),
      ),
    ).toEqual({ ok: true });
    expect(t.stripe.evidence).toHaveLength(1);
    // Staged, not submitted (review High 3): staff attach the files and submit at Stripe, so the
    // case stays open and Stripe's one submission is never spent on a placeholder.
    expect(await t.h.getChargebackCase({ caseId }, meta())).toMatchObject({ status: "open" });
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
