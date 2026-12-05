import { userServiceEvents } from "@heydovo/contracts";
import type { RpcStub } from "@heydovo/sdk";
import { buildEnvelope } from "@heydovo/sdk";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";

import { authSecurityFrom } from "../../src/auth-security";
import { hyperdriveConnect, postgresStore } from "../../src/db";
import type { Deps } from "../../src/deps";
import { createHandlers } from "../../src/handlers";
import { commissionFor } from "../../src/ledger";
import type { Splits } from "../../src/ledger";
import { uuidv7 } from "../../src/lib/ids";
import { createLogger } from "../../src/lib/logger";
import { STRIPE_V2_API_VERSION, stripeOverFetch } from "../../src/stripe-fetch";
import { handleStripeWebhook } from "../../src/webhook";
import { listCards, startCardSetup } from "../../src/vault";
import type { Integration } from "./global-setup";
import { newApprovalId, seedDb, sha256Hex, signed, stripeApi, stripeEvent } from "./support";

/**
 * The wallet against Stripe's TEST mode, for real (D-126): the wallet's own handlers and webhook,
 * on a real Postgres as `svc_wallet_app`, redeeming approvals with auth-security's real Worker
 * over the real AUTH_SECURITY binding, every Stripe call over the network to the owner's test
 * account (checked before anything runs: test/integration/global-setup.ts). Only Stripe's
 * documented test PaymentMethods (pm_card_*), never a card number. Made-up ids, no personal data.
 *
 * Why the handlers and not the Worker's entrypoints: the Worker accepts only a restricted key
 * outside staging (`rk_test_` locally, src/config.ts, docs/ENV.md rule 6, D-140), and the test key is a secret key (`sk_test_`);
 * the first test checks, through the Worker as Wrangler bundles it, that it refuses that key. The
 * handlers are what every entrypoint calls (src/index.ts), with the same adapter and binding.
 *
 * Stripe has no API to pay a Checkout Session, so `checkout.session.completed` stays covered by
 * test/webhook.test.ts; disputes come from Stripe's own dispute test card.
 * Clean-up: every hold still open is cancelled, every customer and connected account deleted.
 */

const setup: Integration = inject("integration");

const SECRET = `whsec_${"it".repeat(16)}`;
const CONNECT_SECRET = `whsec_${"ic".repeat(16)}`;
const meta = () => ({ correlationId: uuidv7() });
const key = () => `it-${uuidv7()}`;

// Reported as not run, with the reason (D-126 item 1: skipped, never faked).
if (setup.skip !== undefined) {
  describe("wallet against Stripe test mode", () => {
    it.skip(`not run: ${setup.skip}`, () => undefined);
  });
}

describe.skipIf(setup.skip !== undefined)(
  `wallet against Stripe test mode${setup.skip === undefined ? "" : ` (skipped: ${setup.skip})`}`,
  () => {
    if (setup.skip !== undefined) return;
    const stripeKey = setup.stripeKey;
    const api = stripeApi(stripeKey);
    const logs: string[] = [];
    const bindings = env as unknown as {
      HYPERDRIVE: Hyperdrive;
      AUTH_SECURITY: unknown;
      WALLET_IT: Fetcher;
      WALLET_IT_RK: Fetcher;
    };
    const depsAt = (now: () => number): Deps => ({
      store: postgresStore(hyperdriveConnect(bindings.HYPERDRIVE)),
      stripe: stripeOverFetch({ secretKey: stripeKey, fetch: (i, init) => fetch(i, init) }),
      auth: authSecurityFrom(bindings.AUTH_SECURITY as RpcStub),
      now,
      logger: (correlationId) =>
        createLogger({
          service: "wallet-payments-service",
          correlationId,
          sink: (line) => logs.push(line),
        }),
      urls: { securePages: "https://heydovo.com", vendorPortal: "https://vendors.heydovo.com" },
      livemode: false,
    });
    const deps = depsAt(() => Date.now());
    const h = createHandlers(deps);
    const started = Date.now();
    let db: Awaited<ReturnType<typeof seedDb>>;

    // What this run made at Stripe, for the clean-up.
    const customers = new Set<string>();
    const intents = new Set<string>();
    const sessions = new Set<string>();
    const accounts = new Set<string>();

    const USER = uuidv7();
    const DISPUTER = uuidv7();
    const VENDOR = uuidv7();
    const TRADE = uuidv7();

    /** A redeemable PIN approval in auth-security's table, as its PIN page would leave it. */
    async function approve(
      userId: string,
      refType: "order" | "booking",
      refId: string,
      amountCents: number,
    ) {
      const id = newApprovalId();
      await db.query(
        `insert into authsec.pin_approvals (id, approval_hash, link_id, user_id, ref_type, ref_id,
           amount_cents, summary_hash, expires_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, now() + interval '5 minutes')`,
        [
          uuidv7(),
          await sha256Hex(id),
          uuidv7(),
          userId,
          refType,
          refId,
          amountCents,
          "a".repeat(64),
        ],
      );
      return id;
    }

    /** The Vault's real path: a SetupIntent, confirmed with a test card, saved by its real event. */
    async function saveCard(userId: string, testCard: string) {
      const out = await startCardSetup(deps, { userId, idempotencyKey: key() });
      const setupId = out.clientSecret.split("_secret_")[0] ?? "";
      const known = await db.query<{ c: string }>(
        "select stripe_customer_id c from wallet.customers where user_id = $1",
        [userId],
      );
      customers.add(known.rows[0]?.c ?? "");
      const confirmed = await api.post(`/v1/setup_intents/${setupId}/confirm`, {
        payment_method: testCard,
      });
      expect(confirmed["status"]).toBe("succeeded");
      const event = await stripeEvent(api, "setup_intent.succeeded", (o) => o["id"] === setupId, {
        since: started,
      });
      const answer = await deliver(event);
      expect(answer).toEqual({ status: 200, outcome: "card_saved" });
      // Every setup for this user is on the one Stripe Customer the wallet keeps for them.
      expect(confirmed["customer"]).toBe(known.rows[0]?.c);
      return { event, paymentMethod: String(confirmed["payment_method"]) };
    }

    async function deliver(event: Record<string, unknown>, secret = SECRET) {
      const body = JSON.stringify(event);
      return handleStripeWebhook(
        deps,
        { platform: SECRET, connect: CONNECT_SECRET },
        new Request("https://wallet.test/webhooks/stripe", {
          method: "POST",
          headers: { "stripe-signature": await signed(body, secret) },
          body,
        }),
        uuidv7(),
      );
    }

    async function hold(
      userId: string,
      refType: "order" | "booking",
      amountCents: number,
      extra: Record<string, unknown> = {},
    ) {
      const refId = uuidv7();
      const input = {
        userId,
        refType,
        refId,
        amountCents,
        approvalId: await approve(userId, refType, refId, amountCents),
        idempotencyKey: key(),
        ...extra,
      };
      const out = (await h.hold(input, meta())) as { holdId: string };
      const pi = await piOf(out.holdId);
      intents.add(pi);
      return { ...out, refId, input, pi };
    }

    async function piOf(holdId: string): Promise<string> {
      const r = await db.query<{ pi: string }>(
        "select stripe_payment_intent_id pi from wallet.holds where id = $1",
        [holdId],
      );
      return r.rows[0]?.pi ?? "";
    }

    /** The events the wallet wrote for a ref (its outbox), by type. */
    async function eventsFor(type: string, refId: string) {
      const r = await db.query<{ data: Record<string, unknown> }>(
        "select envelope->'data' as data from wallet.outbox where type = $1 and envelope->'data'->>'refId' = $2",
        [type, refId],
      );
      return r.rows.map((row) => row.data);
    }

    /** One account's balance over the postings of one ref. */
    async function balanceOf(account: string, refId: string) {
      const r = await db.query<{ s: string }>(
        `select coalesce(sum(e.amount_cents), 0)::text s from wallet.ledger_entries e
           join wallet.ledger_transactions t on t.id = e.transaction_id
          where e.account = $1 and t.ref_id = $2`,
        [account, refId],
      );
      return Number(r.rows[0]?.s);
    }

    /** A product order: 5% commission (500 bps), §3's rounding. */
    const productSplits = (itemsSubtotalCents: number): Splits => ({
      vendorId: VENDOR,
      itemsSubtotalCents,
      vendorCollectedTaxCents: 0,
      platformRemittedItemsTaxCents: 0,
      commissionBps: 500,
      commissionCents: commissionFor(itemsSubtotalCents, 500),
      serviceFeeCents: 250,
      feesTaxCents: 133,
      deliveryFeeShownCents: 799,
      deliveryBookedFeeCents: 799,
      deliveryProvider: "uber_direct",
    });

    beforeAll(async () => {
      db = await seedDb((env as unknown as { SEED: Hyperdrive }).SEED.connectionString);
    });

    afterAll(async () => {
      // Whatever happened above: nothing left held, no customer or account left behind. The
      // database names every customer and PaymentIntent the wallet made, even after a failure.
      const made = await db.query<{ c: string | null; pi: string | null }>(
        `select stripe_customer_id c, null pi from wallet.customers
         union all select null, stripe_payment_intent_id from wallet.holds
           where stripe_payment_intent_id is not null`,
      );
      for (const row of made.rows) {
        if (row.c !== null) customers.add(row.c);
        if (row.pi !== null) intents.add(row.pi);
      }
      for (const pi of intents) {
        const p = await api.get(`/v1/payment_intents/${pi}`).catch(() => undefined);
        if (p?.["status"] === "requires_capture") {
          await api.post(`/v1/payment_intents/${pi}/cancel`, {}).catch(() => undefined);
        }
      }
      for (const cs of sessions) {
        await api.post(`/v1/checkout/sessions/${cs}/expire`, {}).catch(() => undefined);
      }
      for (const c of customers)
        if (c !== "") await api.del(`/v1/customers/${c}`).catch(() => undefined);
      for (const a of accounts) await api.del(`/v1/accounts/${a}`).catch(() => undefined);
      await db.end();
      // No line the wallet logged carries the key.
      // (includes, not toContain: a failing toContain would print the key it looked for.)
      expect(logs.join("\n").includes(stripeKey)).toBe(false);
    });

    it("the Worker as Wrangler bundles it refuses a secret key locally (rk_test_ only outside staging, D-140), naming no value", async () => {
      // The same bundle and values, only the key's shape differs (made-up keys: no Stripe call).
      const refused = await bindings.WALLET_IT.fetch("https://wallet.test/health");
      expect(refused.status).toBe(503);
      expect((await refused.text()).includes("sk_test_")).toBe(false);
      const control = await bindings.WALLET_IT_RK.fetch("https://wallet.test/health");
      expect(control.status).toBe(200);
    });

    it("the adapter's idempotency keys: the same key and request is Stripe's same object; another request under it is refused", async () => {
      const k = `it-customer-${uuidv7()}`;
      const userId = uuidv7();
      const a = await deps.stripe.createCustomer({ userId, idempotencyKey: k });
      customers.add(a.id);
      expect(await deps.stripe.createCustomer({ userId, idempotencyKey: k })).toEqual(a);
      await expect(
        deps.stripe.createCustomer({ userId: uuidv7(), idempotencyKey: k }),
      ).rejects.toMatchObject({
        name: "StripeError",
        failure: "invalid",
      });
    });

    it("the Vault: a SetupIntent confirmed with pm_card_visa is saved by its real, signed event; a replay and a forgery change nothing", async () => {
      const { event } = await saveCard(USER, "pm_card_visa");
      const cards = await listCards(deps, { userId: USER });
      expect(cards).toEqual([
        expect.objectContaining({ brand: "visa", last4: "4242", isDefault: true }),
      ]);
      // The same event again: handled once.
      expect(await deliver(event)).toEqual({ status: 200, outcome: "duplicate" });
      // Signed with another secret: refused before anything is read.
      const forged = { ...event, id: `evt_forged${uuidv7().replaceAll("-", "")}` };
      expect(await deliver(forged, `whsec_${"zz".repeat(16)}`)).toEqual({
        status: 400,
        outcome: "bad_signature",
      });
      expect(await listCards(deps, { userId: USER })).toHaveLength(1);
    });

    it("hold after the PIN: a manual-capture PaymentIntent for the approved amount; a retry is the same hold; the approval is used once", async () => {
      const held = await hold(USER, "order", 5182);
      const pi = await api.get(`/v1/payment_intents/${held.pi}`);
      expect(pi).toMatchObject({
        status: "requires_capture",
        capture_method: "manual",
        amount: 5182,
        currency: "cad",
        livemode: false,
      });
      expect(pi["metadata"]).toMatchObject({
        hold_id: held.holdId,
        ref_id: held.refId,
        purpose: "order_hold",
      });
      expect(await eventsFor("hold.created", held.refId)).toEqual([
        {
          holdId: held.holdId,
          userId: USER,
          refType: "order",
          refId: held.refId,
          amountCents: 5182,
        },
      ]);
      // A card hold posts nothing: the money stays the customer's until the charge (§6).
      expect(await balanceOf("stripe_clearing", held.refId)).toBe(0);
      // The same key: the same hold, nothing new at Stripe.
      expect(await h.hold(held.input, meta())).toEqual({ holdId: held.holdId });
      const list = await api.get(`/v1/payment_intents?customer=${String(pi["customer"])}&limit=10`);
      expect(
        (list["data"] as { metadata: { ref_id: string } }[]).filter(
          (p) => p.metadata.ref_id === held.refId,
        ),
      ).toHaveLength(1);
      // Another key while this hold is live: one live hold per order part (D-022).
      await expect(h.hold({ ...held.input, idempotencyKey: key() }, meta())).rejects.toMatchObject({
        code: "LIMIT_EXCEEDED",
      });

      // Capture for less than held (a substitution): only that is charged, the rest released.
      const splits = productSplits(3500); // 3500 + 250 + 133 + 799 = 4682, commission 175 (5%)
      expect(splits.commissionCents).toBe(175);
      const capKey = key();
      expect(
        await h.capture({ holdId: held.holdId, splits, idempotencyKey: capKey }, meta()),
      ).toEqual({
        holdId: held.holdId,
        capturedCents: 4682,
      });
      // A retry charges nothing more.
      expect(
        await h.capture({ holdId: held.holdId, splits, idempotencyKey: capKey }, meta()),
      ).toEqual({
        holdId: held.holdId,
        capturedCents: 4682,
      });
      const captured = await api.get(`/v1/payment_intents/${held.pi}`);
      expect(captured).toMatchObject({ status: "succeeded", amount_received: 4682 });
      // The ledger: balanced, the vendor owed 3500 − 175.
      const payable = await db.query<{ s: string }>(
        "select coalesce(sum(amount_cents), 0)::text s from wallet.ledger_entries where account = $1",
        [`vendor_payable:${VENDOR}`],
      );
      expect(Number(payable.rows[0]?.s)).toBe(-3325);
      expect(await balanceOf("stripe_clearing", held.refId)).toBe(4682);
      expect(await balanceOf("platform_commission_revenue", held.refId)).toBe(-175);
      expect(await eventsFor("hold.captured", held.refId)).toHaveLength(1);
      const unbalanced = await db.query(
        "select transaction_id from wallet.ledger_entries group by transaction_id having sum(amount_cents) <> 0",
      );
      expect(unbalanced.rows).toHaveLength(0);

      // Refunds to the card that paid: a store's fault (it bears it), its retry, too much, then
      // the rest, which takes from the store only what is left of its 3325 credit (owner, 2026-12-04).
      const partial = {
        refType: "order" as const,
        refId: held.refId,
        amountCents: 1000,
        reasonKind: "substitution_refused" as const,
        reason: "integration test",
        idempotencyKey: key(),
      };
      const first = (await h.refund(partial, meta())) as { refundId: string };
      expect(first).toMatchObject({ refundedCents: 1000, destination: "card" });
      expect(await h.refund(partial, meta())).toEqual(first);
      expect(await balanceOf(`vendor_payable:${VENDOR}`, held.refId)).toBe(-2325);
      await expect(
        h.refund(
          { ...partial, amountCents: 3683, reasonKind: "auto_cancelled", idempotencyKey: key() },
          meta(),
        ),
      ).rejects.toMatchObject({ code: "REFUND_EXCEEDS_PAID" });
      await expect(
        h.refund({ ...partial, refId: uuidv7(), idempotencyKey: key() }, meta()),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      let refunds = await api.get(`/v1/refunds?payment_intent=${held.pi}`);
      expect((refunds["data"] as { amount: number }[]).map((r) => r.amount)).toEqual([1000]);
      await h.refund(
        { ...partial, amountCents: 3682, reasonKind: "customer_cancelled", idempotencyKey: key() },
        meta(),
      );
      refunds = await api.get(`/v1/refunds?payment_intent=${held.pi}`);
      expect((refunds["data"] as { amount: number }[]).map((r) => r.amount).sort()).toEqual([
        1000, 3682,
      ]);
      const charge = await api.get(`/v1/charges/${String(captured["latest_charge"])}`);
      expect(charge).toMatchObject({ amount_refunded: 4682, refunded: true });
      // Everything back: the store is owed nothing and owes nothing; every account of the order is
      // empty, the platform's fee, tax and commission lines included.
      const left = await db.query(
        "select e.account, sum(e.amount_cents)::int as cents from wallet.ledger_entries e join wallet.ledger_transactions t on t.id = e.transaction_id where t.ref_id = $1 group by e.account having sum(e.amount_cents) <> 0",
        [held.refId],
      );
      expect(left.rows).toEqual([]);
      expect(
        (await eventsFor("refund.issued", held.refId)).map((e) => [
          e["destination"],
          e["amountCents"],
        ]),
      ).toEqual([
        ["card", 1000],
        ["card", 3682],
      ]);
      expect(
        await db.query(
          "select transaction_id from wallet.ledger_entries group by transaction_id having sum(amount_cents) <> 0",
        ),
      ).toMatchObject({ rowCount: 0 });
    });

    it("never above the hold: a larger capture is refused and Stripe keeps the hold; a release cancels it", async () => {
      const held = await hold(USER, "order", 2000);
      await expect(
        h.capture(
          { holdId: held.holdId, splits: productSplits(4000), idempotencyKey: key() },
          meta(),
        ),
      ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
      await expect(
        h.capture(
          {
            holdId: held.holdId,
            splits: { ...productSplits(500), commissionCents: 1 },
            idempotencyKey: key(),
          },
          meta(),
        ),
      ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
      expect(await balanceOf("stripe_clearing", held.refId)).toBe(0);
      expect(await api.get(`/v1/payment_intents/${held.pi}`)).toMatchObject({
        status: "requires_capture",
        amount_received: 0,
      });
      const releaseKey = key();
      expect(await h.release({ holdId: held.holdId, idempotencyKey: releaseKey }, meta())).toEqual({
        holdId: held.holdId,
        releasedCents: 2000,
      });
      expect(await h.release({ holdId: held.holdId, idempotencyKey: releaseKey }, meta())).toEqual({
        holdId: held.holdId,
        releasedCents: 2000,
      });
      expect(await api.get(`/v1/payment_intents/${held.pi}`)).toMatchObject({
        status: "canceled",
        amount_received: 0,
      });
      // The hold is gone, but its PIN approval was used: auth-security's real Worker says no.
      await expect(h.hold({ ...held.input, idempotencyKey: key() }, meta())).rejects.toMatchObject({
        code: "APPROVAL_INVALID",
      });
    });

    it("a card the bank declines (pm_card_chargeCustomerFail) and a card that needs 3-D Secure: INSUFFICIENT_FUNDS, nothing left held", async () => {
      await saveCard(USER, "pm_card_chargeCustomerFail");
      const declining = (await listCards(deps, { userId: USER })).find((c) => c.last4 === "0341");
      // Two setups, one Stripe Customer; the first card stays the default.
      expect(
        await db.query("select 1 from wallet.customers where user_id = $1", [USER]),
      ).toMatchObject({ rowCount: 1 });
      expect(declining?.isDefault).toBe(false);
      expect(declining).toBeDefined();
      const refId = uuidv7();
      await expect(
        h.hold(
          {
            userId: USER,
            refType: "order",
            refId,
            amountCents: 1500,
            savedCardId: declining?.cardId,
            approvalId: await approve(USER, "order", refId, 1500),
            idempotencyKey: key(),
          },
          meta(),
        ),
      ).rejects.toMatchObject({ code: "INSUFFICIENT_FUNDS" });
      expect(await db.query("select 1 from wallet.holds where ref_id = $1", [refId])).toMatchObject(
        { rowCount: 0 },
      );

      // 3-D Secure cannot be completed by a test without a browser: the card is attached as the
      // Vault would have saved it (its setup needs 3-D Secure too), and its row written here.
      const customer =
        (
          await db.query<{ c: string }>(
            "select stripe_customer_id c from wallet.customers where user_id = $1",
            [USER],
          )
        ).rows[0]?.c ?? "";
      const pm = await api.post("/v1/payment_methods/pm_card_authenticationRequired/attach", {
        customer,
      });
      const cardId = uuidv7();
      await db.query(
        `insert into wallet.saved_cards (id, user_id, payment_method_id, brand, last4, exp_month, exp_year)
         values ($1, $2, $3, 'visa', '3184', 12, 2034)`,
        [cardId, USER, String(pm["id"])],
      );
      const ref3 = uuidv7();
      await expect(
        h.hold(
          {
            userId: USER,
            refType: "order",
            refId: ref3,
            amountCents: 1500,
            savedCardId: cardId,
            approvalId: await approve(USER, "order", ref3, 1500),
            idempotencyKey: key(),
          },
          meta(),
        ),
      ).rejects.toMatchObject({ code: "INSUFFICIENT_FUNDS" });
      const tried = await api.get(`/v1/payment_intents?customer=${customer}&limit=20`);
      const mine = (tried["data"] as { status: string; metadata: { ref_id?: string } }[]).filter(
        (p) => p.metadata.ref_id === ref3 || p.metadata.ref_id === refId,
      );
      // The declined one never got past requires_payment_method; the 3-D Secure one was cancelled.
      const three = mine.filter((p) => p.metadata.ref_id === ref3);
      expect(three.map((p) => p.status)).toEqual(["canceled"]);
      expect(
        mine
          .filter((p) => p.metadata.ref_id === refId)
          .every((p) => p.status === "requires_payment_method"),
      ).toBe(true);
      expect(await db.query("select 1 from wallet.holds where ref_id = $1", [ref3])).toMatchObject({
        rowCount: 0,
      });
    });

    it("pay by link: a Checkout Session in CAD for the order; a retry is the same link; a new amount closes the old session at Stripe", async () => {
      const refId = uuidv7();
      const input = {
        userId: USER,
        refType: "order" as const,
        refId,
        amountCents: 3000,
        idempotencyKey: key(),
      };
      const link = (await h.createPaymentLink(input, meta())) as { url: string; expiresAt: string };
      expect(link.url).toMatch(/^https:\/\/checkout\.stripe\.com\//);
      expect(Date.parse(link.expiresAt) - Date.now()).toBeGreaterThan(30 * 60_000);
      expect(Date.parse(link.expiresAt) - Date.now()).toBeLessThanOrEqual(31 * 60_000);
      expect(await h.createPaymentLink(input, meta())).toEqual(link);
      // Asked again under another key while it is live: the same link, no new session.
      expect(await h.createPaymentLink({ ...input, idempotencyKey: key() }, meta())).toEqual(link);
      const row = await db.query<{ s: string }>(
        "select session_id s from wallet.payment_links where ref_id = $1",
        [refId],
      );
      const sessionId = row.rows[0]?.s ?? "";
      sessions.add(sessionId);
      const session = await api.get(`/v1/checkout/sessions/${sessionId}`);
      expect(session).toMatchObject({
        status: "open",
        amount_total: 3000,
        currency: "cad",
        mode: "payment",
        livemode: false,
      });
      expect(session["metadata"]).toMatchObject({
        ref_id: refId,
        user_id: USER,
        part: "order",
        purpose: "order_link",
      });
      expect(session["expires_at"]).toBe(Math.floor(Date.parse(link.expiresAt) / 1000));
      expect(session).toMatchObject({
        success_url: "https://heydovo.com/l/paid",
        cancel_url: "https://heydovo.com/l/pay-cancelled",
      });
      // The agreed extra courier cost (D-022) is its own part: its own session beside the order's.
      const extra = (await h.createPaymentLink(
        { ...input, part: "delivery_extra", amountCents: 300, idempotencyKey: key() },
        meta(),
      )) as { url: string };
      expect(extra.url).not.toBe(link.url);
      const links = await db.query<{ s: string; part: string }>(
        "select session_id s, part from wallet.payment_links where ref_id = $1",
        [refId],
      );
      expect(links.rows.map((r) => r.part).sort()).toEqual(["delivery_extra", "order"]);
      for (const r of links.rows) sessions.add(r.s);

      const replaced = (await h.createPaymentLink(
        { ...input, amountCents: 3500, idempotencyKey: key() },
        meta(),
      )) as {
        url: string;
      };
      expect(replaced.url).not.toBe(link.url);
      expect((await api.get(`/v1/checkout/sessions/${sessionId}`))["status"]).toBe("expired");
      const now = await db.query<{ s: string }>(
        "select session_id s from wallet.payment_links where ref_id = $1 and status = 'open'",
        [refId],
      );
      sessions.add(now.rows[0]?.s ?? "");
      expect(
        await h.getCheckoutUrl(
          { userId: USER, refType: "order", refId, idempotencyKey: key() },
          meta(),
        ),
      ).toMatchObject({
        url: replaced.url,
      });
    });

    it("Connect, Accounts v2: a recipient account where the platform carries losses and fees, its retry, and Stripe's hosted onboarding link", async () => {
      const request = {
        vendorId: uuidv7(),
        contactEmail: "vendor-owner@example.com",
        idempotencyKey: key(),
      };
      const made = await deps.stripe.createRecipientAccount(request);
      accounts.add(made.id);
      expect(await deps.stripe.createRecipientAccount(request)).toEqual(made);
      const read = await fetch(
        `https://api.stripe.com/v2/core/accounts/${made.id}?include=defaults`,
        {
          headers: {
            authorization: `Bearer ${stripeKey}`,
            "stripe-version": STRIPE_V2_API_VERSION,
          },
          redirect: "manual",
        },
      );
      expect(read.status).toBe(200);
      const account = await read.json<{
        contact_email?: string;
        defaults?: { currency?: string; responsibilities?: Record<string, string> };
      }>();
      expect(account).toMatchObject({
        contact_email: "vendor-owner@example.com",
        defaults: {
          currency: "cad",
          responsibilities: { fees_collector: "application", losses_collector: "application" },
        },
      });
      const link = await deps.stripe.createAccountLink({
        accountId: made.id,
        refreshUrl: "https://vendors.heydovo.com/settings/payouts?refresh=1",
        returnUrl: "https://vendors.heydovo.com/settings/payouts?done=1",
      });
      expect(link.url.startsWith("https://connect.stripe.com/")).toBe(true);
      expect(link.expiresAt).toBeGreaterThan(Date.now());
    });

    it("Connect: a trades booking at 8% is paid to the vendor's connected account once, for the subtotal less commission", async () => {
      // A card whose charge is available at once (pm_card_bypassPending), so the transfer can go.
      const trader = uuidv7();
      await saveCard(trader, "pm_card_bypassPending");
      const today = new Date().toISOString().slice(0, 10);
      const sub = 12345;
      const commission = commissionFor(sub, 800);
      expect(commission).toBe(988); // 987.6, rounded half up (§3)
      const total = sub + 250;
      const held = await hold(trader, "booking", total);
      await h.capture(
        {
          holdId: held.holdId,
          splits: {
            vendorId: TRADE,
            itemsSubtotalCents: sub,
            vendorCollectedTaxCents: 0,
            platformRemittedItemsTaxCents: 0,
            commissionBps: 800,
            commissionCents: commission,
            serviceFeeCents: 250,
            feesTaxCents: 0,
            deliveryFeeShownCents: 0,
          },
          idempotencyKey: key(),
        },
        meta(),
      );

      // The vendor's connected account: a test account Stripe activates from its test values
      // (createConnectOnboardingLink cannot make one yet: docs/PENDING.md, step 12 real tests).
      const account = await api.post("/v1/accounts", {
        country: "CA",
        email: "vendor@example.com",
        business_type: "individual",
        "controller[stripe_dashboard][type]": "none",
        "controller[fees][payer]": "application",
        "controller[losses][payments]": "application",
        "controller[requirement_collection]": "application",
        "capabilities[transfers][requested]": "true",
        "business_profile[mcc]": "1711",
        "business_profile[url]": "https://accessible.stripe.com",
        "business_profile[product_description]": "Test plumbing",
        "individual[first_name]": "Test",
        "individual[last_name]": "Vendor",
        "individual[email]": "vendor@example.com",
        "individual[phone]": "+16135550123",
        "individual[id_number]": "000000000",
        "individual[dob][day]": "1",
        "individual[dob][month]": "1",
        "individual[dob][year]": "1901",
        "individual[address][line1]": "address_full_match",
        "individual[address][city]": "Winnipeg",
        "individual[address][state]": "MB",
        "individual[address][postal_code]": "R3C 1A1",
        "external_account[object]": "bank_account",
        "external_account[country]": "CA",
        "external_account[currency]": "cad",
        "external_account[routing_number]": "11000-000",
        "external_account[account_number]": "000123456789",
        "tos_acceptance[date]": String(Math.floor(Date.now() / 1000)),
        "tos_acceptance[ip]": "8.8.8.8",
      });
      const acct = String(account["id"]);
      accounts.add(acct);
      expect((account["capabilities"] as { transfers: string }).transfers).toBe("active");
      await db.query(
        "insert into wallet.connect_accounts (vendor_id, stripe_account_id) values ($1, $2)",
        [TRADE, acct],
      );

      // The bank account added at Stripe reaches the wallet as Connect's real event (D-036).
      const bank = await stripeEvent(api, "account.external_account.created", () => true, {
        account: acct,
        since: started,
      });
      const answer = await deliver(bank, CONNECT_SECRET);
      expect(answer).toEqual({ status: 200, outcome: "payout_account_changed" });

      // Eight days on: past the 7-day dispute buffer.
      const later = depsAt(() => Date.now() + 8 * 86_400_000);
      const run = { period: { from: today, to: today }, idempotencyKey: key() };
      const payouts = createHandlers(later);
      await payouts.runPayouts(run, meta());
      await payouts.runPayouts({ ...run, idempotencyKey: key() }, meta());
      const row = await db.query<{
        amount_cents: number;
        status: string;
        stripe_transfer_id: string;
        id: string;
      }>(
        "select id, amount_cents, status, stripe_transfer_id from wallet.payouts where vendor_id = $1",
        [TRADE],
      );
      expect(row.rows).toHaveLength(1);
      // A failed transfer is logged with Stripe's short code (never its message): name it here,
      // so an intermittent failure can be diagnosed from the CI log.
      const why = logs.filter((l) => l.includes("payout_transfer_failed")).join("\n");
      expect(
        row.rows[0],
        `payout not sent; ${why || "no payout_transfer_failed line"}`,
      ).toMatchObject({ amount_cents: sub - commission, status: "sent" });
      const transfers = await api.get(
        `/v1/transfers?transfer_group=payout:${row.rows[0]?.id ?? ""}`,
      );
      expect(transfers["data"]).toEqual([
        expect.objectContaining({
          id: row.rows[0]?.stripe_transfer_id,
          amount: 11357,
          currency: "cad",
          destination: acct,
        }),
      ]);
    });

    it("a dispute (Stripe's dispute test card): the real event opens the case and the reserve; evidence is staged only with two staff approvals, never submitted", async () => {
      await saveCard(DISPUTER, "pm_card_createDispute");
      const splits: Splits = {
        vendorId: VENDOR,
        itemsSubtotalCents: 1500,
        vendorCollectedTaxCents: 0,
        platformRemittedItemsTaxCents: 0,
        commissionBps: 500,
        commissionCents: 75,
        serviceFeeCents: 250,
        feesTaxCents: 0,
        deliveryFeeShownCents: 0,
      };
      const held = await hold(DISPUTER, "order", 1750);
      await h.capture({ holdId: held.holdId, splits, idempotencyKey: key() }, meta());
      const opened = await stripeEvent(
        api,
        "charge.dispute.created",
        (o) => o["payment_intent"] === held.pi,
        { since: started },
      );
      expect(await deliver(opened)).toEqual({ status: 200, outcome: "opened" });
      const disputeId = (opened["data"] as { object: { id: string } }).object.id;
      const c = await db.query<{ id: string }>(
        "select id from wallet.chargebacks where dispute_id = $1",
        [disputeId],
      );
      const caseId = c.rows[0]?.id ?? "";
      expect(await h.getChargebackCase({ caseId }, meta())).toMatchObject({
        caseId,
        userId: DISPUTER,
        amountCents: 1750,
        reservedCents: 1750,
        status: "open",
      });

      const staff = async (role: string, refId = caseId) => {
        const staffId = uuidv7();
        await db.query(
          "insert into authsec.staff_roles (auth_user_id, role, email) values ($1, $2, $3)",
          [staffId, role, `staff-${staffId}@example.com`],
        );
        const id = newApprovalId();
        await db.query(
          `insert into authsec.staff_approvals (id, approval_hash, staff_id, action, ref_type, ref_id,
             idempotency_key, expires_at)
           values ($1, $2, $3, 'chargeback_evidence', 'chargeback', $4, $5, now() + interval '1 hour')`,
          [uuidv7(), await sha256Hex(id), staffId, refId, key()],
        );
        return id;
      };
      const finance = await staff("finance");
      await expect(
        h.submitChargebackEvidence(
          {
            caseId,
            evidenceKeys: ["chargebacks/it/receipt.pdf"],
            approvalIds: [finance],
            idempotencyKey: key(),
          },
          meta(),
        ),
      ).rejects.toMatchObject({ code: "STAFF_APPROVAL_REQUIRED" });
      expect(
        (
          (await api.get(`/v1/disputes/${disputeId}`))["evidence"] as {
            uncategorized_text: unknown;
          }
        ).uncategorized_text,
      ).toBeNull();

      const elsewhere = await staff("support", uuidv7());
      await expect(
        h.submitChargebackEvidence(
          {
            caseId,
            evidenceKeys: ["chargebacks/it/receipt.pdf"],
            approvalIds: [finance, elsewhere],
            idempotencyKey: key(),
          },
          meta(),
        ),
      ).rejects.toMatchObject({ code: "APPROVAL_INVALID" });
      expect(
        (
          (await api.get(`/v1/disputes/${disputeId}`))["evidence"] as {
            uncategorized_text: unknown;
          }
        ).uncategorized_text,
      ).toBeNull();
      const support = await staff("support");
      expect(
        await h.submitChargebackEvidence(
          {
            caseId,
            evidenceKeys: ["chargebacks/it/receipt.pdf"],
            approvalIds: [finance, support],
            idempotencyKey: key(),
          },
          meta(),
        ),
      ).toEqual({ ok: true });
      const dispute = await api.get(`/v1/disputes/${disputeId}`);
      expect((dispute["evidence"] as { uncategorized_text: string }).uncategorized_text).toContain(
        caseId,
      );
      expect((dispute["evidence_details"] as { submission_count: number }).submission_count).toBe(
        0,
      );
      expect(dispute["status"]).toBe("needs_response");
      expect(await h.getChargebackCase({ caseId }, meta())).toMatchObject({ status: "open" });
    });

    it("erasure (user.closed): the Stripe Customer is deleted, which removes its cards at Stripe, and the Vault rows go", async () => {
      const customer =
        (
          await db.query<{ c: string }>(
            "select stripe_customer_id c from wallet.customers where user_id = $1",
            [USER],
          )
        ).rows[0]?.c ?? "";
      const event = buildEnvelope(
        userServiceEvents["user.closed"],
        {
          data: {
            userId: USER,
            mode: "delete",
            closedAt: new Date().toISOString(),
            erasureDueAt: new Date(Date.now() + 86_400_000).toISOString(),
          },
          correlationId: uuidv7(),
          idempotencyKey: key(),
          actor: { kind: "system" },
        },
        () => Date.now(),
      );
      expect(await h.handleEvent(event)).toBe("processed");
      expect(await api.get(`/v1/customers/${customer}`)).toMatchObject({ deleted: true });
      expect(await listCards(deps, { userId: USER })).toEqual([]);
    });
  },
);
