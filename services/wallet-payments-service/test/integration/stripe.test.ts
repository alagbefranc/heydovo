import { authSecurityEvents, userServiceEvents } from "@heydovo/contracts";
import type { RpcStub } from "@heydovo/sdk";
import { buildEnvelope } from "@heydovo/sdk";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";

import { authSecurityFrom } from "../../src/auth-security";
import { hyperdriveConnect, postgresStore } from "../../src/db";
import { SYSTEM } from "../../src/deps";
import type { Deps } from "../../src/deps";
import { createHandlers } from "../../src/handlers";
import { commissionFor } from "../../src/ledger";
import type { Splits } from "../../src/ledger";
import { uuidv7 } from "../../src/lib/ids";
import { createLogger } from "../../src/lib/logger";
import { payoutSetup } from "../../src/payout-setup";
import { StripeError } from "../../src/stripe";
import type { RecipientAccount } from "../../src/stripe";
import { STRIPE_V2_API_VERSION, stripeOverFetch } from "../../src/stripe-fetch";
import { payoutEmailFrom, vendorTimezoneFrom } from "../../src/vendor-service";
import { handleStripeWebhook } from "../../src/webhook";
import type { Integration } from "./global-setup";
import {
  newApprovalId,
  newVaultPass,
  seedDb,
  sha256Hex,
  signed,
  storeWithOwner,
  stripeApi,
  stripeEvent,
} from "./support";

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
 * test/webhook.test.ts; disputes come from Stripe's own dispute test card. A link on our pay page
 * (D-152) is paid for real: the PaymentIntent confirmed with a test card as Stripe.js would, and
 * Stripe's own events delivered, signed, to the webhook.
 * The Vault (D-156): a right PIN on the Vault page leaves a one-time pass in auth-security's table,
 * beside the PIN's row; both are seeded here as that page would leave them (the PIN page needs a
 * browser: the accepted exception for approvals, in the service's CLAUDE.md), and redeeming the
 * pass, minting the `vault` link and answering whether the Vault may change are auth-security's
 * own code, for real.
 * Clean-up: every hold still open is cancelled, every customer and connected account deleted.
 */

const setup: Integration = inject("integration");
const skip = setup.skip ?? setup.stripeSkip;

const SECRET = `whsec_${"it".repeat(16)}`;
const CONNECT_SECRET = `whsec_${"ic".repeat(16)}`;
const meta = () => ({ correlationId: uuidv7() });
const key = () => `it-${uuidv7()}`;
/** Stripe's own hosted onboarding, on the two hosts it may answer (D-248). */
const STRIPE_LINK = /^https:\/\/(?:connect|accounts)\.stripe\.com\//;

// Reported as not run, with the reason (D-126 item 1: skipped, never faked).
if (skip !== undefined) {
  describe("wallet against Stripe test mode", () => {
    it.skip(`not run: ${skip}`, () => undefined);
  });
}

describe.skipIf(skip !== undefined)(
  `wallet against Stripe test mode${skip === undefined ? "" : ` (skipped: ${skip})`}`,
  () => {
    if (setup.skip !== undefined || setup.stripeKey === undefined) return;
    const stripeKey = setup.stripeKey;
    const api = stripeApi(stripeKey);
    const logs: string[] = [];
    const bindings = env as unknown as {
      HYPERDRIVE: Hyperdrive;
      AUTH_SECURITY: unknown;
      VENDOR_SERVICE: unknown;
      WALLET_IT: Fetcher;
      WALLET_IT_RK: Fetcher;
      /** auth-security's real SecurePagesApi (test only): resolves our pay_link as the gateway does. */
      AUTH_PAGES: { resolveLink(input: unknown, meta: unknown): Promise<unknown> };
    };
    const logger = (correlationId: string) =>
      createLogger({
        service: "wallet-payments-service",
        correlationId,
        sink: (line) => logs.push(line),
      });
    const depsAt = (now: () => number): Deps => ({
      store: postgresStore(hyperdriveConnect(bindings.HYPERDRIVE)),
      stripe: stripeOverFetch({ secretKey: stripeKey, fetch: (i, init) => fetch(i, init) }),
      auth: authSecurityFrom(bindings.AUTH_SECURITY as RpcStub),
      vendorTimezone: vendorTimezoneFrom(bindings.VENDOR_SERVICE as RpcStub, logger),
      payoutEmail: payoutEmailFrom(bindings.VENDOR_SERVICE as RpcStub, logger),
      now,
      logger,
      urls: { securePages: "https://heydovo.com", vendorPortal: "https://vendors.heydovo.com" },
      payLinkMode: "checkout",
      payoutSetup: true,
      livemode: false,
    });
    const deps = depsAt(() => Date.now());
    const h = createHandlers(deps);
    // PAY_LINK_MODE=embedded (D-152): the same handlers and stack, links on our pay page.
    const he = createHandlers({ ...deps, payLinkMode: "embedded" });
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
    /** The trade's connected account, which Stripe has everything it needs for. */
    let finishedAccount: string | undefined;

    /**
     * A redeemable PIN approval in auth-security's table, as its PIN page would leave it: bound to
     * the card chosen on the approve page and the points, when there are (D-156 item 5).
     */
    async function approve(
      userId: string,
      refType: "order" | "booking",
      refId: string,
      amountCents: number,
      chosen: { savedCardId?: string | undefined; pointsUsed?: number } = {},
    ) {
      const id = newApprovalId();
      await db.query(
        `insert into authsec.pin_approvals (id, approval_hash, link_id, user_id, ref_type, ref_id,
           amount_cents, summary_hash, expires_at, points_used, saved_card_id)
         values ($1, $2, $3, $4, $5, $6, $7, $8, now() + interval '5 minutes', $9, $10)`,
        [
          uuidv7(),
          await sha256Hex(id),
          uuidv7(),
          userId,
          refType,
          refId,
          amountCents,
          "a".repeat(64),
          chosen.pointsUsed ?? 0,
          chosen.savedCardId ?? null,
        ],
      );
      return id;
    }

    /** A PIN's row as auth-security's setup page leaves it: a hash of the right shape, never checked. */
    const PIN_HASH = `$argon2id$v=19$m=19456,t=2,p=1$${"c2FsdA".padEnd(22, "A")}$${"aGFzaA".padEnd(43, "A")}`;
    async function withPin(userId: string) {
      await db.query(
        `insert into authsec.pins (user_id, pin_hash, pepper_version, set_at)
         values ($1, $2, 1, now() - interval '30 days') on conflict (user_id) do nothing`,
        [userId, PIN_HASH],
      );
    }

    type VaultAction = "open" | "add_card" | "set_default" | "remove_card";
    /** A right PIN on the Vault page: the one-time pass `verifyVaultPin` leaves (D-156 item 3). */
    async function vaultPass(userId: string, action: VaultAction, cardId?: string) {
      await withPin(userId);
      const pass = newVaultPass();
      await db.query(
        `insert into authsec.vault_passes (id, pass_hash, link_id, user_id, action, card_id, expires_at)
         values ($1, $2, $3, $4, $5, $6, now() + interval '5 minutes')`,
        [uuidv7(), await sha256Hex(pass), uuidv7(), userId, action, cardId ?? null],
      );
      return pass;
    }

    interface Card {
      cardId: string;
      brand: string;
      last4: string;
      isDefault: boolean;
    }
    /** The approve page's card list (listCards, through the contract-checked handler). */
    async function cardsOf(userId: string): Promise<Card[]> {
      return ((await h.listCards({ userId }, meta())) as { cards: Card[] }).cards;
    }

    /** The Vault page's add-card step after a right PIN: a SetupIntent for Stripe's card form. */
    async function beginSetup(userId: string) {
      const out = (await h.startCardSetup(
        { userId, vaultPass: await vaultPass(userId, "add_card") },
        meta(),
      )) as { clientSecret: string };
      const setupId = out.clientSecret.split("_secret_")[0] ?? "";
      const known = await db.query<{ c: string }>(
        "select stripe_customer_id c from wallet.customers where user_id = $1",
        [userId],
      );
      const customer = known.rows[0]?.c ?? "";
      customers.add(customer);
      return { setupId, customer };
    }

    /** The card form confirming the SetupIntent with a test card, and Stripe's signed event for it. */
    async function confirmSetup(setupId: string, testCard: string) {
      const confirmed = await api.post(`/v1/setup_intents/${setupId}/confirm`, {
        payment_method: testCard,
      });
      expect(confirmed["status"]).toBe("succeeded");
      const event = await stripeEvent(api, "setup_intent.succeeded", (o) => o["id"] === setupId, {
        since: started,
      });
      return { confirmed, event, paymentMethod: String(confirmed["payment_method"]) };
    }

    /** The Vault's real path: a pass, a SetupIntent confirmed with a test card, its real event. */
    async function saveCard(userId: string, testCard: string) {
      const { setupId, customer } = await beginSetup(userId);
      const { confirmed, event, paymentMethod } = await confirmSetup(setupId, testCard);
      const answer = await deliver(event);
      expect(answer).toEqual({ status: 200, outcome: "card_saved" });
      // Every setup for this user is on the one Stripe Customer the wallet keeps for them.
      expect(confirmed["customer"]).toBe(customer);
      return { event, paymentMethod };
    }

    /** A payment method's customer at Stripe: null once detached. */
    async function customerOfPm(pm: string) {
      return (await api.get(`/v1/payment_methods/${pm}`))["customer"];
    }

    /** Whether any keyed answer the wallet stored holds this text. */
    async function keptInKeyed(text: string) {
      const r = await db.query(
        "select 1 from wallet.idempotency where position($1 in response::text) > 0",
        [text],
      );
      return (r.rowCount ?? 0) > 0;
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
           where stripe_payment_intent_id is not null
         union all select null, payment_intent_id from wallet.payment_links
           where payment_intent_id is not null`,
      );
      for (const row of made.rows) {
        if (row.c !== null) customers.add(row.c);
        if (row.pi !== null) intents.add(row.pi);
      }
      for (const pi of intents) {
        const p = await api.get(`/v1/payment_intents/${pi}`).catch(() => undefined);
        if (p?.["status"] === "requires_capture" || p?.["status"] === "requires_payment_method") {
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
      const cards = await cardsOf(USER);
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
      expect(await cardsOf(USER)).toHaveLength(1);
    });

    it("the Vault link (D-156 item 2): auth-security's real Worker mints a 15-minute `vault` link; the agent's retry re-keys it, another person's never meets it, and a retry after it expired is IDEMPOTENCY_KEY_REUSED; none without a PIN, while it is locked or must be reset; the 6th in an hour is RATE_LIMITED", async () => {
      interface Link {
        url: string;
        expiresAt: string;
      }
      const link = (userId: string, idempotencyKey = key()) =>
        h.createVaultLink({ userId, idempotencyKey }, meta()) as Promise<Link>;
      const tokenOf = (url: string) => url.split("/l/")[1] ?? "";
      const view = (url: string) =>
        bindings.AUTH_PAGES.resolveLink({ token: tokenOf(url) }, meta());
      // The RPC promise's rejection is caught on the promise itself, else it is reported unhandled.
      const refused = (url: string) =>
        view(url).then(
          () => undefined,
          (e: unknown) => e,
        );

      const u = uuidv7();
      await withPin(u);
      const agentKey = key();
      const first = await link(u, agentKey);
      expect(first.url).toMatch(/^https:\/\/heydovo\.com\/l\/[A-Za-z0-9_-]{43}$/);
      expect(Date.parse(first.expiresAt) - Date.now()).toBeGreaterThan(14 * 60_000);
      expect(Date.parse(first.expiresAt) - Date.now()).toBeLessThanOrEqual(15 * 60_000);
      expect(await view(first.url)).toMatchObject({ purpose: "vault", userId: u });
      // The agent's retry with its key: the same link under a new token; the first stops working.
      const again = await link(u, agentKey);
      expect(again.expiresAt).toBe(first.expiresAt);
      expect(again.url).not.toBe(first.url);
      expect(await refused(first.url)).toMatchObject({ code: "LINK_INVALID" });
      expect(await view(again.url)).toMatchObject({ purpose: "vault", userId: u });
      // The agent's key for another person is that person's own link: the user is part of the key,
      // so no answer tells of someone else's link.
      const someoneElse = uuidv7();
      await withPin(someoneElse);
      const theirs = await link(someoneElse, agentKey);
      expect(await view(theirs.url)).toMatchObject({ purpose: "vault", userId: someoneElse });
      expect(await view(again.url)).toMatchObject({ purpose: "vault", userId: u });
      // The token is neither logged nor kept here.
      expect(logs.join("\n")).not.toContain(tokenOf(again.url));
      expect(await keptInKeyed(tokenOf(again.url))).toBe(false);
      // A retry once the link has expired cannot re-key it: refused as it is, so the agent takes a
      // new key (the link's times moved back as the test-only superuser).
      await db.query(
        `update authsec.secure_links set created_at = now() - interval '20 minutes',
           expires_at = now() - interval '5 minutes' where user_id = $1 and purpose = 'vault'`,
        [u],
      );
      await expect(link(u, agentKey)).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });
      // Four more new links make five in the hour; the sixth is refused (D-081 C13).
      for (let i = 0; i < 4; i++) await link(u);
      await expect(link(u)).rejects.toMatchObject({ code: "RATE_LIMITED" });

      // No PIN: Dovo offers to set one up instead. A lock or a required reset: no link either.
      await expect(link(uuidv7())).rejects.toMatchObject({ code: "NOT_FOUND" });
      const locked = uuidv7();
      await withPin(locked);
      await db.query(
        "update authsec.pins set failed_attempts = 5, locked_at = now() where user_id = $1",
        [locked],
      );
      await expect(link(locked)).rejects.toMatchObject({ code: "PIN_LOCKED" });
      const mustReset = uuidv7();
      await withPin(mustReset);
      await db.query("update authsec.pins set reset_required_at = now() where user_id = $1", [
        mustReset,
      ]);
      await expect(link(mustReset)).rejects.toMatchObject({ code: "PIN_RESET_REQUIRED" });
    });

    it("getVault after a right PIN: the cards with expiry and the points, once; the same pass again, or a pass for another action or person, is APPROVAL_INVALID; nothing kept", async () => {
      interface Vault {
        cards: Record<string, unknown>[];
        points: { balance: number; arriving: unknown[] };
      }
      const open = (vaultPass: string) =>
        h.getVault({ userId: USER, vaultPass }, meta()) as Promise<Vault>;
      const pass = await vaultPass(USER, "open");
      const out = await open(pass);
      // Brand, last 4, expiry and the default only (D-091 item 7).
      expect(out.cards).toHaveLength(1);
      expect(out.cards[0]).toMatchObject({ brand: "visa", last4: "4242", isDefault: true });
      expect(Object.keys(out.cards[0] ?? {}).sort()).toEqual(
        ["brand", "cardId", "expMonth", "expYear", "isDefault", "last4"].sort(),
      );
      expect(typeof out.cards[0]?.["expYear"]).toBe("number");
      expect(out.points).toEqual({ balance: 0, arriving: [] });
      // Used once: a replayed request shows nothing, and the page asks for the PIN again.
      await expect(open(pass)).rejects.toMatchObject({ code: "APPROVAL_INVALID" });
      await expect(open(await vaultPass(USER, "add_card"))).rejects.toMatchObject({
        code: "APPROVAL_INVALID",
      });
      await expect(open(await vaultPass(uuidv7(), "open"))).rejects.toMatchObject({
        code: "APPROVAL_INVALID",
      });
      // Redeemed under the wallet's own key, never anything the page sent.
      const redeemed = await db.query<{ k: string }>(
        "select redeem_key k from authsec.vault_passes where pass_hash = $1",
        [await sha256Hex(pass)],
      );
      expect(redeemed.rows[0]?.k).toMatch(/^vault:[0-9a-f-]{36}$/);
      expect(logs.join("\n")).not.toContain(pass);
      expect(
        (await db.query("select 1 from wallet.idempotency where method = 'getVault'")).rowCount,
      ).toBe(0);
    });

    it("startCardSetup after a right PIN: a SetupIntent on the customer's one Stripe Customer naming the Vault, the user and when the setup began; the pass once; its secret neither kept nor logged", async () => {
      const before = Date.now();
      const pass = await vaultPass(USER, "add_card");
      const out = (await h.startCardSetup({ userId: USER, vaultPass: pass }, meta())) as {
        clientSecret: string;
      };
      const setupId = out.clientSecret.split("_secret_")[0] ?? "";
      const customer = (
        await db.query<{ c: string }>(
          "select stripe_customer_id c from wallet.customers where user_id = $1",
          [USER],
        )
      ).rows[0]?.c;
      const setup = await api.get(`/v1/setup_intents/${setupId}`);
      expect(setup).toMatchObject({
        customer,
        status: "requires_payment_method",
        usage: "off_session",
        payment_method_types: ["card"],
        livemode: false,
      });
      const metadata = setup["metadata"] as Record<string, string>;
      expect(Object.keys(metadata).sort()).toEqual(["purpose", "setup_began_at", "user_id"]);
      expect(metadata).toMatchObject({ purpose: "vault_card", user_id: USER });
      expect(metadata["setup_began_at"]).toMatch(/^\d{4}-\d\d-\d\dT[\d:.]+Z$/);
      const began = Date.parse(metadata["setup_began_at"] ?? "");
      expect(began).toBeGreaterThanOrEqual(before);
      expect(began).toBeLessThanOrEqual(Date.now());
      await expect(
        h.startCardSetup({ userId: USER, vaultPass: pass }, meta()),
      ).rejects.toMatchObject({ code: "APPROVAL_INVALID" });
      expect(logs.join("\n")).not.toContain(out.clientSecret);
      expect(await keptInKeyed(out.clientSecret)).toBe(false);
      expect(
        (await db.query("select 1 from wallet.idempotency where method = 'startCardSetup'"))
          .rowCount,
      ).toBe(0);
      await api.post(`/v1/setup_intents/${setupId}/cancel`, {});
    });

    it("a freeze after the setup began (D-156 item 12): Stripe's real event saves no card and the payment method leaves the customer at Stripe; its redelivery is ignored", async () => {
      const u = uuidv7();
      const { setupId } = await beginSetup(u);
      const { event, paymentMethod } = await confirmSetup(setupId, "pm_card_visa");
      await db.query(
        `insert into authsec.blocks (id, subject_type, subject_id, kind, reason)
         values ($1, 'user', $2, 'frozen', 'test: frozen after the setup began')`,
        [uuidv7(), u],
      );
      expect(await deliver(event)).toEqual({ status: 200, outcome: "card_refused" });
      expect(await customerOfPm(paymentMethod)).toBeNull();
      expect(await cardsOf(u)).toEqual([]);
      // Redelivered: the payment method is no customer's any more, so it is ignored (nothing asked,
      // nothing detached again).
      expect(await deliver(event)).toEqual({ status: 200, outcome: "ignored" });
      expect(await cardsOf(u)).toEqual([]);
    });

    it("a PIN reset after the setup began (D-156 items 11 and 12): no card, the payment method detached at Stripe", async () => {
      const u = uuidv7();
      const { setupId } = await beginSetup(u);
      await db.query("update authsec.pins set reset_at = now() where user_id = $1", [u]);
      const { event, paymentMethod } = await confirmSetup(setupId, "pm_card_visa");
      expect(await deliver(event)).toEqual({ status: 200, outcome: "card_refused" });
      expect(await customerOfPm(paymentMethod)).toBeNull();
      expect(await cardsOf(u)).toEqual([]);
    });

    it("ten cards (D-156 item 7): an 11th setup is refused after its pass is used, and Stripe's event for a setup begun before the tenth is refused and detached", async () => {
      const u = uuidv7();
      const { setupId } = await beginSetup(u);
      const { event, paymentMethod } = await confirmSetup(setupId, "pm_card_visa");
      // Ten cards saved meanwhile, written as the webhook writes them (the wallet's own store).
      await deps.store.tx(
        SYSTEM,
        async (tx) => {
          for (let i = 0; i < 10; i++) {
            await tx.insertCard({
              id: uuidv7(),
              userId: u,
              paymentMethodId: `pm_fakeTEN${uuidv7().replaceAll("-", "")}`,
              brand: "visa",
              last4: "4242",
              expMonth: 12,
              expYear: 2034,
              isDefault: i === 0,
              createdAt: new Date(),
            });
          }
        },
        "write",
      );
      const pass = await vaultPass(u, "add_card");
      await expect(h.startCardSetup({ userId: u, vaultPass: pass }, meta())).rejects.toMatchObject({
        code: "LIMIT_EXCEEDED",
      });
      // The pass was used before the count was read, so a link without the PIN learns nothing.
      await expect(h.startCardSetup({ userId: u, vaultPass: pass }, meta())).rejects.toMatchObject({
        code: "APPROVAL_INVALID",
      });
      expect(await deliver(event)).toEqual({ status: 200, outcome: "card_refused" });
      expect(await customerOfPm(paymentMethod)).toBeNull();
      expect(await cardsOf(u)).toHaveLength(10);
    });

    it("setDefaultCard and removeCard after a right PIN: each pass bound to its card; a same-key repeat answers without redeeming again; the default moved there and back; a removed card is detached at Stripe and the next becomes the default; one Stripe already detached is removed too", async () => {
      const u = uuidv7();
      const visa = await saveCard(u, "pm_card_visa");
      const mastercard = await saveCard(u, "pm_card_mastercard");
      const [first, second] = await cardsOf(u);
      expect(first).toMatchObject({ last4: "4242", isDefault: true });
      expect(second).toMatchObject({ last4: "4444", isDefault: false });
      const firstId = first?.cardId ?? "";
      const secondId = second?.cardId ?? "";
      // A pass given for one card changes no other.
      await expect(
        h.setDefaultCard(
          {
            userId: u,
            cardId: secondId,
            vaultPass: await vaultPass(u, "set_default", firstId),
            idempotencyKey: key(),
          },
          meta(),
        ),
      ).rejects.toMatchObject({ code: "APPROVAL_INVALID" });
      const setPass = await vaultPass(u, "set_default", secondId);
      const set = { userId: u, cardId: secondId, vaultPass: setPass, idempotencyKey: key() };
      expect(await h.setDefaultCard(set, meta())).toEqual({ ok: true });
      // The pass is spent: only the stored answer can say yes again.
      expect(await h.setDefaultCard(set, meta())).toEqual({ ok: true });
      expect((await cardsOf(u)).map((c) => [c.last4, c.isDefault])).toEqual([
        ["4242", false],
        ["4444", true],
      ]);
      // And back to the older card: Postgres checks the one-default index row by row, so the old
      // default is cleared before the new one is set.
      const back = {
        userId: u,
        cardId: firstId,
        vaultPass: await vaultPass(u, "set_default", firstId),
        idempotencyKey: key(),
      };
      expect(await h.setDefaultCard(back, meta())).toEqual({ ok: true });
      expect((await cardsOf(u)).map((c) => [c.last4, c.isDefault])).toEqual([
        ["4242", true],
        ["4444", false],
      ]);
      // Removing the default: detached at Stripe, and the other card becomes the default.
      const remove = {
        userId: u,
        cardId: firstId,
        vaultPass: await vaultPass(u, "remove_card", firstId),
        idempotencyKey: key(),
      };
      expect(await h.removeCard(remove, meta())).toEqual({ ok: true });
      expect(await h.removeCard(remove, meta())).toEqual({ ok: true });
      expect(await customerOfPm(visa.paymentMethod)).toBeNull();
      expect(await customerOfPm(mastercard.paymentMethod)).not.toBeNull();
      expect(await cardsOf(u)).toEqual([
        expect.objectContaining({ cardId: secondId, last4: "4444", isDefault: true }),
      ]);
      // A card Stripe already detached (an earlier try past Stripe's 24-hour key): Stripe refuses a
      // second detach, the payment method is read back as no customer's, and the row goes.
      await api.post(`/v1/payment_methods/${mastercard.paymentMethod}/detach`, {});
      expect(await customerOfPm(mastercard.paymentMethod)).toBeNull();
      expect(
        await h.removeCard(
          {
            userId: u,
            cardId: secondId,
            vaultPass: await vaultPass(u, "remove_card", secondId),
            idempotencyKey: key(),
          },
          meta(),
        ),
      ).toEqual({ ok: true });
      expect(await cardsOf(u)).toEqual([]);
      expect(logs.join("\n")).not.toContain(setPass);
      expect(await keptInKeyed(setPass)).toBe(false);
    });

    it("a hold on the card chosen on the approve page (D-156 item 5): auth-security redeems the approval only for that card, and Stripe holds on it", async () => {
      const u = uuidv7();
      await saveCard(u, "pm_card_visa");
      const chosen = await saveCard(u, "pm_card_mastercard");
      const cards = await cardsOf(u);
      const visaId = cards.find((c) => c.last4 === "4242")?.cardId;
      const mastercardId = cards.find((c) => c.last4 === "4444")?.cardId;
      const refId = uuidv7();
      const input = {
        userId: u,
        refType: "order",
        refId,
        amountCents: 1800,
        approvalId: await approve(u, "order", refId, 1800, { savedCardId: mastercardId }),
      };
      // Without the choice (the default card) or with another card: refused, nothing held.
      await expect(h.hold({ ...input, idempotencyKey: key() }, meta())).rejects.toMatchObject({
        code: "APPROVAL_INVALID",
      });
      await expect(
        h.hold({ ...input, savedCardId: visaId, idempotencyKey: key() }, meta()),
      ).rejects.toMatchObject({ code: "APPROVAL_INVALID" });
      const out = (await h.hold(
        { ...input, savedCardId: mastercardId, idempotencyKey: key() },
        meta(),
      )) as { holdId: string };
      const pi = await piOf(out.holdId);
      intents.add(pi);
      expect(await api.get(`/v1/payment_intents/${pi}`)).toMatchObject({
        status: "requires_capture",
        amount: 1800,
        payment_method: chosen.paymentMethod,
      });
      await h.release({ holdId: out.holdId, idempotencyKey: key() }, meta());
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

    /**
     * The wallet as a retry finds it once Stripe forgot the first try's key (24 hours: no test can
     * wait it out): the refund already made can only be found by reading Stripe, so sending one is
     * a failure here. `lost` is the first try: Stripe makes the refund, then our write fails.
     */
    const lostWrite = (): Deps => ({
      ...deps,
      store: {
        tx: (actor, work, access) =>
          access === "write"
            ? Promise.reject(new Error("database lost"))
            : deps.store.tx(actor, work, access),
      },
    });
    const lateRetry = (): Deps => ({
      ...deps,
      stripe: {
        ...deps.stripe,
        createRefund: () => Promise.reject(new Error("a second refund was sent")),
      },
    });
    const refundsAt = async (pi: string) =>
      ((await api.get(`/v1/refunds?payment_intent=${pi}`))["data"] as { amount: number }[]).map(
        (r) => r.amount,
      );

    it("a refund Stripe made and the wallet did not record is found at Stripe by its late retry, never sent again; another of the same amount is its own (D-243)", async () => {
      const held = await hold(USER, "order", 5182);
      await h.capture(
        { holdId: held.holdId, splits: productSplits(4000), idempotencyKey: key() },
        meta(),
      );
      const part = () => ({
        refType: "order" as const,
        refId: held.refId,
        amountCents: 500,
        reasonKind: "substitution_refused" as const,
        reason: "integration test",
        itemId: uuidv7(),
        idempotencyKey: key(),
      });
      const first = part();
      await expect(createHandlers(lostWrite()).refund(first, meta())).rejects.toMatchObject({
        code: "UNAVAILABLE",
      });
      expect(await refundsAt(held.pi)).toEqual([500]);
      expect(await eventsFor("refund.issued", held.refId)).toHaveLength(0);
      // Another item's refund of the same amount is not taken for it: it is sent.
      expect(await h.refund(part(), meta())).toMatchObject({ refundedCents: 500 });
      expect(await refundsAt(held.pi)).toEqual([500, 500]);
      expect(await createHandlers(lateRetry()).refund(first, meta())).toMatchObject({
        refundedCents: 500,
        destination: "card",
      });
      expect(await refundsAt(held.pi)).toEqual([500, 500]);
      expect(await eventsFor("refund.issued", held.refId)).toHaveLength(2);
      expect(await balanceOf("stripe_clearing", held.refId)).toBe(5182 - 1000);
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
      const declining = (await cardsOf(USER)).find((c) => c.last4 === "0341");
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
            approvalId: await approve(USER, "order", refId, 1500, {
              savedCardId: declining?.cardId,
            }),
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
            approvalId: await approve(USER, "order", ref3, 1500, { savedCardId: cardId }),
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
      expect(link.url).toMatch(STRIPE_LINK);
      expect(link.expiresAt).toBeGreaterThan(Date.now());
    });

    it("where a store's payout set-up stands (D-256): a new account waits for its owner and is never ready; nothing of the account is answered or logged", async () => {
      const vendorId = uuidv7();
      const made = await deps.stripe.createRecipientAccount({
        vendorId,
        contactEmail: "vendor-owner@example.com",
        idempotencyKey: key(),
      });
      accounts.add(made.id);
      await db.query(
        "insert into wallet.connect_accounts (vendor_id, stripe_account_id) values ($1, $2)",
        [vendorId, made.id],
      );
      const actor = {
        kind: "vendor",
        id: uuidv7(),
        vendorId,
        role: "owner",
        locationIds: [],
        vendorStatus: "approved",
        via: "portal",
      };
      // Stripe works out what a new account needs a moment after it is made, and may take longer
      // than the 2 seconds it is given (`unknown`): opened again as a page would be, ten times at most.
      let answer: unknown;
      for (let tries = 0; tries < 10; tries++) {
        if (tries > 0) await new Promise((resolve) => setTimeout(resolve, 2_000));
        answer = await h.getPayoutSetup({ actor }, meta());
        expect(answer).not.toMatchObject({ state: "ready" });
        if ((answer as { state: string }).state === "action_needed") break;
      }
      // Stripe's words for it (no id, no detail): both parts asked for came back, neither null.
      const said = await deps.stripe.getRecipientAccount({ accountId: made.id });
      expect(answer, `Stripe said ${JSON.stringify(said)}`).toMatchObject({
        state: "action_needed",
      });
      expect(said).toMatchObject({
        closed: false,
        transfers: { status: expect.any(String) as string },
      });
      expect(said.requirements).toBeDefined();
      expect(logs.join("\n")).not.toContain(made.id);
    });

    it("a store owner's bank set-up link (D-248): two first presses at once end with one Stripe account, one row and one email to the owner; a repeat of a press gets a new link; no link or email is kept or logged", async () => {
      // The owner's email is the one Supabase Auth has confirmed, through vendor-service.
      const { vendorId, email } = await storeWithOwner(db, setup);
      const press = () => ({
        actor: {
          kind: "vendor",
          id: uuidv7(),
          vendorId,
          role: "owner",
          locationIds: [],
          vendorStatus: "approved",
          via: "portal",
        },
        twoFactorAt: new Date(Date.now() - 60_000).toISOString(),
        idempotencyKey: key(),
      });
      const ask = async (input: ReturnType<typeof press>) =>
        ((await h.createConnectOnboardingLink(input, meta())) as { url: string }).url;
      const rows = async () =>
        (
          await db.query<{ id: string }>(
            "select stripe_account_id id from wallet.connect_accounts where vendor_id = $1",
            [vendorId],
          )
        ).rows.map((r) => r.id);

      const presses = [press(), press()] as const;
      const links: string[] = [];
      /** The links given; a press that got none was told to try again, never anything else. */
      const settle = (outcomes: PromiseSettledResult<string>[]) => {
        for (const r of outcomes)
          if (r.status === "fulfilled") links.push(r.value);
          else expect(r.reason).toMatchObject({ code: "UNAVAILABLE" });
      };
      // Stripe may refuse the second of two requests with one key at the same moment (409), and may
      // take longer than the 6 seconds it is given to make the account (ONBOARDING_ACCOUNT_MS).
      settle(await Promise.allSettled(presses.map(ask)));
      // Both told to try again: the same press again, as its owner would, three times at most.
      let repeats = 0;
      for (; links.length === 0 && repeats < 3; repeats++) {
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        settle(await Promise.allSettled([ask(presses[0])]));
      }
      // In the CI log, so that Stripe being slow for both is seen when it becomes a habit.
      if (repeats > 0)
        createLogger({ service: "wallet-payments-service", correlationId: uuidv7() }).warn(
          "D-248 sandbox test: neither first press got a link, so the first was repeated",
          { repeats, links: links.length },
        );
      const accountIds = await rows();
      for (const id of accountIds) accounts.add(id);
      expect(accountIds).toHaveLength(1);
      expect(links.length).toBeGreaterThanOrEqual(1);

      // Each press repeated, and one more: a new link each time, for the same one account.
      for (const input of [...presses, press()]) links.push(await ask(input));
      expect(new Set(links).size).toBe(links.length);
      for (const url of links) expect(url).toMatch(STRIPE_LINK);
      expect(await rows()).toEqual(accountIds);
      // Stripe answers this store's key with that account: no second one was made under it.
      expect(
        await deps.stripe.createRecipientAccount({
          vendorId,
          contactEmail: email,
          idempotencyKey: `wallet:connect:${vendorId}`,
        }),
      ).toEqual({ id: accountIds[0] });
      const told = await db.query<{ envelope: string }>(
        `select envelope::text envelope from wallet.outbox
         where envelope->>'type' = 'payout_account.changed' and envelope->'data'->>'vendorId' = $1`,
        [vendorId],
      );
      expect(told.rows).toHaveLength(1);

      for (const secret of [email, ...links]) {
        expect(await keptInKeyed(secret)).toBe(false);
        expect(told.rows[0]?.envelope).not.toContain(secret);
        expect(logs.join("\n")).not.toContain(secret);
      }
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
      // (createConnectOnboardingLink's is paid only once its owner has filled in Stripe's pages).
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
        // Without it Stripe pays the account but not its bank, and asks the owner for it (D-256).
        "individual[relationship][title]": "Owner",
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
      finishedAccount = acct;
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

    // --- D-152: payment links authorised on our pay page (PAY_LINK_MODE=embedded) ---------------

    /** Our pay_link link and its PaymentIntent, made by the embedded mode. */
    async function payLink(
      refType: "order" | "booking",
      amountCents: number,
      extra: Record<string, unknown> = {},
    ) {
      const refId = uuidv7();
      const input = {
        userId: USER,
        refType,
        refId,
        amountCents,
        summaryHash: "b".repeat(64),
        idempotencyKey: key(),
        ...extra,
      };
      const link = (await he.createPaymentLink(input, meta())) as {
        url: string;
        expiresAt: string;
      };
      const row = await db.query<{ pi: string; hold: string }>(
        "select payment_intent_id pi, hold_id hold from wallet.payment_links where ref_id = $1 and status = 'open'",
        [refId],
      );
      const pi = row.rows[0]?.pi ?? "";
      intents.add(pi);
      return { link, refId, input, pi, holdId: row.rows[0]?.hold ?? "" };
    }

    /** The customer's browser confirming with a test card (what Stripe.js does on our page). */
    const confirmWith = (pi: string, pm: string) =>
      api.post(`/v1/payment_intents/${pi}/confirm`, { payment_method: pm });

    /** Every event of `type` for one object, at least `count` of them, oldest first. */
    async function eventsOf(type: string, objectId: string, count: number) {
      for (let i = 0; i < 30; i++) {
        const page = await api.get(
          `/v1/events?type=${type}&limit=100&created[gte]=${String(Math.floor(started / 1000) - 5)}`,
        );
        const found = (page["data"] as Record<string, unknown>[])
          .filter((e) => (e["data"] as { object: { id: string } }).object.id === objectId)
          .reverse();
        if (found.length >= count) return found;
        await new Promise((r) => setTimeout(r, 2000));
      }
      throw new Error(`fewer than ${String(count)} ${type} events within a minute`);
    }

    const session = (refId: string, refType: "order" | "booking" = "order", userId = USER) =>
      he.getPaymentSession({ userId, refType, refId }, meta());

    it("embedded: our pay_link link and an unconfirmed manual-capture PaymentIntent; the page gets its client secret, nobody stores it", async () => {
      const { link, refId, input, pi, holdId } = await payLink("order", 3000);
      // Our link, minted by auth-security's real Worker, never Stripe's URL.
      expect(link.url).toMatch(/^https:\/\/heydovo\.com\/l\/[A-Za-z0-9_-]{43}$/);
      expect(Date.parse(link.expiresAt) - Date.now()).toBeGreaterThan(29 * 60_000);
      expect(Date.parse(link.expiresAt) - Date.now()).toBeLessThanOrEqual(30 * 60_000);
      const view = await bindings.AUTH_PAGES.resolveLink(
        { token: link.url.split("/l/")[1] },
        meta(),
      );
      expect(view).toMatchObject({
        purpose: "pay_link",
        userId: USER,
        refType: "order",
        refId,
        amountCents: 3000,
      });
      const intent = await api.get(`/v1/payment_intents/${pi}`);
      expect(intent).toMatchObject({
        status: "requires_payment_method",
        amount: 3000,
        currency: "cad",
        capture_method: "manual",
        payment_method_types: ["card"],
        transfer_group: refId,
        customer: null,
        livemode: false,
      });
      expect(intent["metadata"]).toMatchObject({
        purpose: "order_link",
        hold_id: holdId,
        ref_id: refId,
        user_id: USER,
        part: "order",
      });
      // Whoever holds the texted link reads the PaymentIntent through its client secret: no personal
      // data on it, only ids (gateway review, D-152).
      expect(intent).toMatchObject({
        receipt_email: null,
        shipping: null,
        description: null,
        customer: null,
        payment_method: null,
      });
      expect(Object.keys(intent["metadata"] as object).sort()).toEqual(
        ["hold_id", "part", "purpose", "ref_id", "ref_type", "user_id"].sort(),
      );
      // The token is kept nowhere here (the owner, D-152 amendment): no row, no keyed answer.
      const token = link.url.split("/l/")[1] ?? "";
      const kept = await db.query(
        `select 1 from wallet.payment_links where position($1 in coalesce(url, '')) > 0
         union all select 1 from wallet.idempotency where position($1 in response::text) > 0`,
        [token],
      );
      expect(kept.rowCount).toBe(0);
      const row = await db.query<{ url: string | null }>(
        "select url from wallet.payment_links where ref_id = $1",
        [refId],
      );
      expect(row.rows).toEqual([{ url: null }]);
      // A retry, and a new key while it is live: the same link and PaymentIntent, a fresh token
      // (the old one stops working), the same expiry.
      const resolve = (url: string) =>
        bindings.AUTH_PAGES.resolveLink({ token: url.split("/l/")[1] }, meta());
      // The RPC promise's rejection is caught on the promise itself, else it is reported unhandled.
      const refused = (url: string) =>
        resolve(url).then(
          () => undefined,
          (e: unknown) => e,
        );
      const retried = (await he.createPaymentLink(input, meta())) as typeof link;
      expect(retried.expiresAt).toBe(link.expiresAt);
      expect(retried.url).not.toBe(link.url);
      expect(await refused(link.url)).toMatchObject({ code: "LINK_INVALID" });
      expect(await resolve(retried.url)).toMatchObject({ refId, amountCents: 3000 });
      const reused = (await he.createPaymentLink(
        { ...input, idempotencyKey: key() },
        meta(),
      )) as typeof link;
      expect(reused.expiresAt).toBe(link.expiresAt);
      expect(await refused(retried.url)).toMatchObject({ code: "LINK_INVALID" });
      expect(await resolve(reused.url)).toMatchObject({ refId, amountCents: 3000 });
      expect(
        (await db.query("select 1 from wallet.payment_links where ref_id = $1", [refId])).rowCount,
      ).toBe(1);
      // Once auth-security has used, voided or expired the link it cannot be minted again: a
      // same-key retry answers LINK_EXPIRED, terminal, not UNAVAILABLE (the owner, D-152 amendment).
      await db.query(
        "update authsec.secure_links set used_at = now() where purpose = 'pay_link' and ref_id = $1",
        [refId],
      );
      await expect(he.createPaymentLink(input, meta())).rejects.toMatchObject({
        code: "LINK_EXPIRED",
      });

      const paid = (await session(refId)) as { clientSecret: string; amountCents: number };
      expect(paid).toEqual({
        clientSecret: intent["client_secret"],
        amountCents: 3000,
        expiresAt: link.expiresAt,
      });
      await expect(session(refId, "order", uuidv7())).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(session(uuidv7())).rejects.toMatchObject({ code: "NOT_FOUND" });
      // The secret is in no row of the wallet (links, answers, events) and in no log line.
      const leaked = await db.query(
        `select 1 from wallet.payment_links where position($1 in coalesce(url, '')) > 0
         union all select 1 from wallet.idempotency where position($1 in response::text) > 0
         union all select 1 from wallet.outbox where position($1 in envelope::text) > 0`,
        [paid.clientSecret],
      );
      expect(leaked.rowCount).toBe(0);
      expect(logs.join("\n").includes(paid.clientSecret)).toBe(false);

      // One open link per ref (Fable L3): the extra part waits while the order's link is open.
      await expect(
        he.createPaymentLink(
          { ...input, part: "delivery_extra", amountCents: 300, idempotencyKey: key() },
          meta(),
        ),
      ).rejects.toMatchObject({ code: "LIMIT_EXCEEDED" });
      // A new amount cancels the old PaymentIntent at Stripe first.
      const replaced = (await he.createPaymentLink(
        { ...input, amountCents: 3500, idempotencyKey: key() },
        meta(),
      )) as { url: string };
      expect(replaced.url).not.toBe(link.url);
      expect((await api.get(`/v1/payment_intents/${pi}`))["status"]).toBe("canceled");
      expect(await session(refId)).toMatchObject({ amountCents: 3500 });
      // The same amount under a new summary (items swapped) is a new link too (§8, review M4).
      const third = await db.query<{ pi: string }>(
        "select payment_intent_id pi from wallet.payment_links where ref_id = $1 and status = 'open'",
        [refId],
      );
      const resummed = (await he.createPaymentLink(
        { ...input, amountCents: 3500, summaryHash: "c".repeat(64), idempotencyKey: key() },
        meta(),
      )) as { url: string };
      expect(resummed.url).not.toBe(replaced.url);
      expect((await api.get(`/v1/payment_intents/${third.rows[0]?.pi ?? ""}`))["status"]).toBe(
        "canceled",
      );
    });

    it("embedded: the signed amount_capturable_updated, re-read from Stripe, makes one link_auth hold; capture charges at Stripe; nothing sits in user_hold", async () => {
      const { refId, pi, holdId } = await payLink("order", 5182);
      expect(await confirmWith(pi, "pm_card_visa")).toMatchObject({ status: "requires_capture" });
      const [event] = await eventsOf("payment_intent.amount_capturable_updated", pi, 1);
      if (event === undefined) throw new Error("no event");
      expect(await deliver(event)).toEqual({ status: 200, outcome: "held" });
      expect(await deliver(event)).toEqual({ status: 200, outcome: "duplicate" });
      const row = await db.query<{ kind: string; capture_before: Date | null }>(
        "select kind, capture_before from wallet.holds where id = $1",
        [holdId],
      );
      expect(row.rows[0]?.kind).toBe("link_auth");
      const before = row.rows[0]?.capture_before?.getTime() ?? 0;
      expect(before - Date.now()).toBeGreaterThan(6 * 86_400_000);
      expect(before - Date.now()).toBeLessThanOrEqual(7 * 86_400_000);
      expect(await eventsFor("payment.succeeded", refId)).toEqual([
        { userId: USER, refType: "order", refId, amountCents: 5182, method: "link" },
      ]);
      expect(await eventsFor("hold.created", refId)).toHaveLength(1);
      // An authorisation posts nothing: the money stays on the customer's card (D-089, D-152).
      expect(await balanceOf("stripe_clearing", refId)).toBe(0);
      await expect(session(refId)).rejects.toMatchObject({ code: "CONFLICT" });

      // The charge at fulfilment captures less than authorised; the rest is released by Stripe.
      const s = productSplits(3500);
      const total = 4682; // 3500 + 250 + 133 + 799, below the 5182 authorised
      expect(await h.capture({ holdId, splits: s, idempotencyKey: key() }, meta())).toEqual({
        holdId,
        capturedCents: total,
      });
      expect(await api.get(`/v1/payment_intents/${pi}`)).toMatchObject({
        status: "succeeded",
        amount_received: total,
      });
      expect(await balanceOf(`user_hold:${holdId}`, refId)).toBe(0);
      expect(await balanceOf("stripe_clearing", refId)).toBe(total);
    });

    it("embedded: a release voids the authorisation at Stripe (no refund); a PIN hold's event is not a link's", async () => {
      const { pi, holdId } = await payLink("order", 2000);
      await confirmWith(pi, "pm_card_visa");
      const [event] = await eventsOf("payment_intent.amount_capturable_updated", pi, 1);
      if (event === undefined) throw new Error("no event");
      expect(await deliver(event)).toEqual({ status: 200, outcome: "held" });
      expect(await h.release({ holdId, idempotencyKey: key() }, meta())).toEqual({
        holdId,
        releasedCents: 2000,
      });
      const voided = await api.get(`/v1/payment_intents/${pi}`);
      expect(voided["status"]).toBe("canceled");
      expect(voided["amount_received"]).toBe(0);
      const refunds = await api.get(`/v1/refunds?payment_intent=${pi}`);
      expect(refunds["data"]).toEqual([]);

      const card = await hold(USER, "order", 1500);
      const [cardEvent] = await eventsOf("payment_intent.amount_capturable_updated", card.pi, 1);
      if (cardEvent === undefined) throw new Error("no event");
      expect(await deliver(cardEvent)).toEqual({ status: 200, outcome: "ignored" });
    });

    it("embedded: an amount changed at Stripe, or an authorisation after the link expired, is voided and confirms nothing", async () => {
      const wrong = await payLink("order", 3000);
      await api.post(`/v1/payment_intents/${wrong.pi}`, { amount: "2999" });
      await confirmWith(wrong.pi, "pm_card_visa");
      const [e1] = await eventsOf("payment_intent.amount_capturable_updated", wrong.pi, 1);
      if (e1 === undefined) throw new Error("no event");
      expect(await deliver(e1)).toEqual({ status: 200, outcome: "sent_back" });
      expect((await api.get(`/v1/payment_intents/${wrong.pi}`))["status"]).toBe("canceled");
      expect(await eventsFor("payment.succeeded", wrong.refId)).toEqual([]);

      const late = await payLink("order", 3100);
      // The link's 30 minutes passed before the bank authorised (its page was still open).
      await db.query(
        "update wallet.payment_links set expires_at = now() - interval '1 minute' where ref_id = $1",
        [late.refId],
      );
      await confirmWith(late.pi, "pm_card_visa");
      const [e2] = await eventsOf("payment_intent.amount_capturable_updated", late.pi, 1);
      if (e2 === undefined) throw new Error("no event");
      expect(await deliver(e2)).toEqual({ status: 200, outcome: "sent_back" });
      expect((await api.get(`/v1/payment_intents/${late.pi}`))["status"]).toBe("canceled");
      expect(
        (await db.query("select 1 from wallet.holds where ref_id = $1", [late.refId])).rowCount,
      ).toBe(0);
      await expect(session(late.refId)).rejects.toMatchObject({ code: "LINK_EXPIRED" });
    });

    it("embedded: five declines cancel the PaymentIntent (card testing); a cancelled PaymentIntent closes its link; the sweep voids expired ones", async () => {
      const tested = await payLink("order", 1200);
      for (let i = 0; i < 5; i++) {
        await confirmWith(tested.pi, "pm_card_visa_chargeDeclined").catch(() => undefined);
      }
      const failed = await eventsOf("payment_intent.payment_failed", tested.pi, 5);
      const outcomes = [];
      for (const e of failed) outcomes.push((await deliver(e)).outcome);
      expect(outcomes).toEqual(["counted", "counted", "counted", "counted", "cancelled"]);
      expect((await api.get(`/v1/payment_intents/${tested.pi}`))["status"]).toBe("canceled");
      expect(await eventsFor("payment.failed", tested.refId)).toEqual([
        {
          userId: USER,
          refType: "order",
          refId: tested.refId,
          amountCents: 1200,
          method: "link",
          reasonCode: "too_many_declines",
        },
      ]);
      await expect(session(tested.refId)).rejects.toMatchObject({ code: "LINK_EXPIRED" });

      const dropped = await payLink("order", 1300);
      await api.post(`/v1/payment_intents/${dropped.pi}/cancel`, {});
      const [c] = await eventsOf("payment_intent.canceled", dropped.pi, 1);
      if (c === undefined) throw new Error("no event");
      expect(await deliver(c)).toEqual({ status: 200, outcome: "expired" });
      await expect(session(dropped.refId)).rejects.toMatchObject({ code: "LINK_EXPIRED" });

      // A 3-D Secure challenge left open keeps its secret on reload (review L2), and is swept
      // like an untouched one (reviews M3, security M2).
      const stale = await payLink("order", 1400);
      const challenged = await payLink("order", 1500);
      await confirmWith(challenged.pi, "pm_card_authenticationRequired").catch(() => undefined);
      expect((await api.get(`/v1/payment_intents/${challenged.pi}`))["status"]).toBe(
        "requires_action",
      );
      expect(await session(challenged.refId)).toMatchObject({ amountCents: 1500 });
      await db.query(
        "update wallet.payment_links set expires_at = now() - interval '1 minute' where ref_id = any($1)",
        [[stale.refId, challenged.refId]],
      );
      expect(await he.sweepLinks(uuidv7())).toBeGreaterThanOrEqual(2);
      for (const swept of [stale, challenged]) {
        expect((await api.get(`/v1/payment_intents/${swept.pi}`))["status"]).toBe("canceled");
        const st = await db.query<{ status: string }>(
          "select status from wallet.payment_links where ref_id = $1",
          [swept.refId],
        );
        expect(st.rows[0]?.status).toBe("expired");
      }
    });

    it("embedded: the sweep settles a payment whose webhook never came (an endpoint missing the event): an authorisation in time held once, a booking paid at once held in user_hold, one authorised after its link expired voided; the events landing later change nothing", async () => {
      /** Its link past expiry exactly when the bank made the charge: authorised in time, swept. */
      const expireAtCharge = async (pi: string, refId: string) => {
        const intent = await api.get(`/v1/payment_intents/${pi}?expand[]=latest_charge`);
        const created = (intent["latest_charge"] as { created: number }).created;
        await db.query(
          "update wallet.payment_links set expires_at = to_timestamp($1) where ref_id = $2",
          [created, refId],
        );
        while (Date.now() <= created * 1000 + 1000) await new Promise((r) => setTimeout(r, 250));
      };
      const inDays = (d: number) => new Date(Date.now() + d * 86_400_000).toISOString();
      const order = await payLink("order", 2100);
      expect(await confirmWith(order.pi, "pm_card_visa")).toMatchObject({
        status: "requires_capture",
      });
      await expireAtCharge(order.pi, order.refId);
      const booking = await payLink("booking", 2300, { slotEndsAt: inDays(10) });
      expect(await confirmWith(booking.pi, "pm_card_visa")).toMatchObject({ status: "succeeded" });
      await expireAtCharge(booking.pi, booking.refId);
      const late = await payLink("order", 2200);
      // The link's 30 minutes passed before the bank authorised (its page was still open).
      await db.query(
        "update wallet.payment_links set expires_at = now() - interval '1 minute' where ref_id = $1",
        [late.refId],
      );
      await confirmWith(late.pi, "pm_card_visa");
      // No event delivered: the endpoint never sent them. Other open links in this database may
      // share the runs (at most 50 each), so the sweep runs until these three are settled, each run
      // a minute later on its clock, so it starts elsewhere among the links.
      const mine = [order.refId, booking.refId, late.refId];
      for (let run = 0; run < 10; run++) {
        const at = Date.now() + run * 60_000;
        await createHandlers({ ...depsAt(() => at), payLinkMode: "embedded" }).sweepLinks(uuidv7());
        const open = await db.query(
          "select 1 from wallet.payment_links where ref_id = any($1) and status = 'open'",
          [mine],
        );
        if (open.rowCount === 0) break;
      }

      const linkStatus = async (refId: string) =>
        (
          await db.query<{ status: string }>(
            "select status from wallet.payment_links where ref_id = $1",
            [refId],
          )
        ).rows[0]?.status;
      const holdsOf = async (refId: string) =>
        (
          await db.query<{ id: string; kind: string }>(
            "select id, kind from wallet.holds where ref_id = $1",
            [refId],
          )
        ).rows;
      expect(await linkStatus(order.refId)).toBe("paid");
      expect(await holdsOf(order.refId)).toEqual([{ id: order.holdId, kind: "link_auth" }]);
      expect(await eventsFor("payment.succeeded", order.refId)).toHaveLength(1);
      expect(await eventsFor("hold.created", order.refId)).toHaveLength(1);
      // Held, not charged: the authorisation waits at Stripe for the charge at fulfilment.
      expect((await api.get(`/v1/payment_intents/${order.pi}`))["status"]).toBe("requires_capture");
      expect(await linkStatus(booking.refId)).toBe("paid");
      expect(await holdsOf(booking.refId)).toEqual([{ id: booking.holdId, kind: "link" }]);
      expect(await balanceOf(`user_hold:${booking.holdId}`, booking.refId)).toBe(-2300);
      expect(await linkStatus(late.refId)).toBe("expired");
      expect(await holdsOf(late.refId)).toEqual([]);
      expect(await eventsFor("payment.succeeded", late.refId)).toEqual([]);
      expect((await api.get(`/v1/payment_intents/${late.pi}`))["status"]).toBe("canceled");
      expect(logs.some((l) => l.includes("link settled by the sweep"))).toBe(true);

      // Stripe's real events arrive after all: nothing twice, nothing sent back.
      for (const [type, made] of [
        ["payment_intent.amount_capturable_updated", order],
        ["payment_intent.succeeded", booking],
        ["payment_intent.amount_capturable_updated", late],
      ] as const) {
        const [event] = await eventsOf(type, made.pi, 1);
        if (event === undefined) throw new Error("no event");
        expect(await deliver(event)).toEqual({ status: 200, outcome: "ignored" });
      }
      expect(await holdsOf(order.refId)).toHaveLength(1);
      expect(await eventsFor("payment.succeeded", order.refId)).toHaveLength(1);
      expect(await eventsFor("payment.succeeded", booking.refId)).toHaveLength(1);
      expect((await api.get(`/v1/refunds?payment_intent=${booking.pi}`))["data"]).toEqual([]);

      // The holds are real: released, the authorisation is voided and the payment refunded.
      await h.release({ holdId: order.holdId, idempotencyKey: key() }, meta());
      expect((await api.get(`/v1/payment_intents/${order.pi}`))["status"]).toBe("canceled");
      await h.release({ holdId: booking.holdId, idempotencyKey: key() }, meta());
      const refunds = await api.get(`/v1/refunds?payment_intent=${booking.pi}`);
      expect((refunds["data"] as { amount: number }[]).map((r) => r.amount)).toEqual([2300]);
    });

    it("embedded: a trades booking whose slot ends more than 5 days out, or names no slot, is charged at once (held in user_hold, a release is a refund); within 5 days, or past, it is authorised", async () => {
      const inDays = (d: number) => new Date(Date.now() + d * 86_400_000).toISOString();
      for (const extra of [{ slotEndsAt: inDays(4) }, { slotEndsAt: inDays(-1) }]) {
        const soon = await payLink("booking", 7000, extra);
        expect((await api.get(`/v1/payment_intents/${soon.pi}`))["capture_method"]).toBe("manual");
        const k = await db.query<{ k: string }>(
          "select hold_kind k from wallet.payment_links where ref_id = $1",
          [soon.refId],
        );
        expect(k.rows[0]?.k).toBe("link_auth");
      }
      const noSlot = await payLink("booking", 6000);
      expect((await api.get(`/v1/payment_intents/${noSlot.pi}`))["capture_method"]).toBe(
        "automatic",
      );
      const { refId, pi, holdId } = await payLink("booking", 8000, { slotEndsAt: inDays(10) });
      expect((await api.get(`/v1/payment_intents/${pi}`))["capture_method"]).toBe("automatic");
      expect(await confirmWith(pi, "pm_card_visa")).toMatchObject({ status: "succeeded" });
      const [event] = await eventsOf("payment_intent.succeeded", pi, 1);
      if (event === undefined) throw new Error("no event");
      expect(await deliver(event)).toEqual({ status: 200, outcome: "held" });
      const kind = await db.query<{ kind: string }>("select kind from wallet.holds where id = $1", [
        holdId,
      ]);
      expect(kind.rows[0]?.kind).toBe("link");
      expect(await balanceOf(`user_hold:${holdId}`, refId)).toBe(-8000);
      expect(await h.release({ holdId, idempotencyKey: key() }, meta())).toEqual({
        holdId,
        releasedCents: 8000,
      });
      const refunds = await api.get(`/v1/refunds?payment_intent=${pi}`);
      expect((refunds["data"] as { amount: number }[]).map((r) => r.amount)).toEqual([8000]);
      expect(await balanceOf(`user_hold:${holdId}`, refId)).toBe(0);
    });

    it("embedded: a part of a link payment given back, its write lost, is found at Stripe by its late retry; a second part of the same amount is its own (D-243)", async () => {
      const inTen = new Date(Date.now() + 10 * 86_400_000).toISOString();
      const { refId, pi, holdId } = await payLink("booking", 8000, { slotEndsAt: inTen });
      expect(await confirmWith(pi, "pm_card_visa")).toMatchObject({ status: "succeeded" });
      const [event] = await eventsOf("payment_intent.succeeded", pi, 1);
      if (event === undefined) throw new Error("no event");
      expect(await deliver(event)).toEqual({ status: 200, outcome: "held" });
      const first = { holdId, amountCents: 3000, idempotencyKey: key() };
      await expect(createHandlers(lostWrite()).release(first, meta())).rejects.toMatchObject({
        code: "UNAVAILABLE",
      });
      expect(await refundsAt(pi)).toEqual([3000]);
      expect(await balanceOf(`user_hold:${holdId}`, refId)).toBe(-8000);
      const second = { ...first, idempotencyKey: key() };
      expect(await h.release(second, meta())).toEqual({ holdId, releasedCents: 3000 });
      expect(await createHandlers(lateRetry()).release(first, meta())).toEqual({
        holdId,
        releasedCents: 3000,
      });
      expect(await refundsAt(pi)).toEqual([3000, 3000]);
      expect(await balanceOf(`user_hold:${holdId}`, refId)).toBe(-2000);
      expect(await h.release({ holdId, idempotencyKey: key() }, meta())).toEqual({
        holdId,
        releasedCents: 2000,
      });
      expect(await balanceOf(`user_hold:${holdId}`, refId)).toBe(0);
    });

    /** A trades booking's splits (8%, no delivery): §3's commission given by the caller. */
    const tradeSplits = (itemsSubtotalCents: number, commissionCents: number, fee = 0): Splits => ({
      vendorId: TRADE,
      itemsSubtotalCents,
      vendorCollectedTaxCents: 0,
      platformRemittedItemsTaxCents: 0,
      commissionBps: 800,
      commissionCents,
      serviceFeeCents: fee,
      feesTaxCents: 0,
      deliveryFeeShownCents: 0,
    });

    it("a booking's final extra on a saved card (D-166 items 2-4, 12): a second PIN hold redeemed by auth-security, both parts charged with 8% of the final pre-tax total, no points", async () => {
      const payer = uuidv7();
      await saveCard(payer, "pm_card_visa");
      // The call-out: 7001 before tax (560 alone), plus the $2.50 fee.
      const callOut = await hold(payer, "booking", 7001 + 250);
      const refId = callOut.refId;
      // The final price is 7057 before tax: the extra is 56 (4 alone; 565 on the whole, not 564).
      const extraInput = {
        userId: payer,
        refType: "booking" as const,
        refId,
        amountCents: 56,
        approvalId: await approve(payer, "booking", refId, 56),
        part: "final_extra" as const,
        idempotencyKey: key(),
      };
      const extra = (await h.hold(extraInput, meta())) as { holdId: string };
      // A retry is the same hold; the approval was used once.
      expect(await h.hold(extraInput, meta())).toEqual(extra);
      await expect(h.hold({ ...extraInput, idempotencyKey: key() }, meta())).rejects.toMatchObject({
        code: "LIMIT_EXCEEDED",
      });
      const extraPi = await piOf(extra.holdId);
      intents.add(extraPi);
      expect(await api.get(`/v1/payment_intents/${extraPi}`)).toMatchObject({
        amount: 56,
        currency: "cad",
        capture_method: "manual",
        status: "requires_capture",
        metadata: { part: "final_extra", ref_type: "booking" },
      });

      await h.capture(
        { holdId: callOut.holdId, splits: tradeSplits(7001, 560, 250), idempotencyKey: key() },
        meta(),
      );
      // The extra alone would round to 4: the booking's commission is on the final total.
      await expect(
        h.capture(
          { holdId: extra.holdId, splits: tradeSplits(56, 4), idempotencyKey: key() },
          meta(),
        ),
      ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
      expect(
        await h.capture(
          { holdId: extra.holdId, splits: tradeSplits(56, 5), idempotencyKey: key() },
          meta(),
        ),
      ).toEqual({ holdId: extra.holdId, capturedCents: 56 });
      expect(await api.get(`/v1/payment_intents/${extraPi}`)).toMatchObject({
        status: "succeeded",
        amount_received: 56,
      });
      expect(await balanceOf("platform_commission_revenue", refId)).toBe(-commissionFor(7057, 800));
      expect(await balanceOf(`vendor_payable:${TRADE}`, refId)).toBe(-(7057 - 565));
      expect(await balanceOf("stripe_clearing", refId)).toBe(7057 + 250);
      const points = await db.query("select 1 from wallet.points_entries where user_id = $1", [
        payer,
      ]);
      expect(points.rows).toHaveLength(0);
    });

    it("one PIN approval places one hold (review F1): the call-out's approval and key sent again as part final_extra is refused by auth-security's real redemption", async () => {
      const payer = uuidv7();
      await saveCard(payer, "pm_card_visa");
      const callOut = await hold(payer, "booking", 8000);
      await expect(h.hold({ ...callOut.input, part: "final_extra" }, meta())).rejects.toMatchObject(
        { code: "APPROVAL_INVALID" },
      );
      const holds = await db.query<{ part: string }>(
        "select part from wallet.holds where ref_id = $1",
        [callOut.refId],
      );
      expect(holds.rows).toEqual([{ part: "order" }]);
      // The order's own retry still finds its hold.
      expect(await h.hold(callOut.input, meta())).toEqual({ holdId: callOut.holdId });
    });

    it("embedded: a link payer's higher final price is a pay link for the difference only (D-166 item 4): refused while the call-out's link is open, then paid, held as final_extra and charged", async () => {
      const past = new Date(Date.now() - 3_600_000).toISOString();
      const first = await payLink("booking", 5000, { slotEndsAt: past });
      const refId = first.refId;
      const difference = {
        userId: USER,
        refType: "booking" as const,
        refId,
        amountCents: 1200,
        part: "final_extra" as const,
        summaryHash: "c".repeat(64),
        slotEndsAt: past,
      };
      // One open link per ref: the call-out's must be paid first.
      await expect(
        he.createPaymentLink({ ...difference, idempotencyKey: key() }, meta()),
      ).rejects.toMatchObject({ code: "LIMIT_EXCEEDED" });
      expect(await confirmWith(first.pi, "pm_card_visa")).toMatchObject({
        status: "requires_capture",
      });
      const [paid] = await eventsOf("payment_intent.amount_capturable_updated", first.pi, 1);
      if (paid === undefined) throw new Error("no event");
      expect(await deliver(paid)).toEqual({ status: 200, outcome: "held" });

      const link = (await he.createPaymentLink(
        { ...difference, idempotencyKey: key() },
        meta(),
      )) as { url: string };
      expect(link.url).toMatch(/^https:\/\/heydovo\.com\/l\/[A-Za-z0-9_-]{43}$/);
      const row = await db.query<{ pi: string; hold: string; kind: string }>(
        "select payment_intent_id pi, hold_id hold, hold_kind kind from wallet.payment_links where ref_id = $1 and part = 'final_extra'",
        [refId],
      );
      const pi = row.rows[0]?.pi ?? "";
      const holdId = row.rows[0]?.hold ?? "";
      intents.add(pi);
      expect(row.rows[0]?.kind).toBe("link_auth");
      expect(await api.get(`/v1/payment_intents/${pi}`)).toMatchObject({
        amount: 1200,
        capture_method: "manual",
        metadata: { part: "final_extra" },
      });
      // The pay page answers for the ref's latest link: the difference.
      expect(await session(refId, "booking")).toMatchObject({ amountCents: 1200 });
      expect(await confirmWith(pi, "pm_card_visa")).toMatchObject({ status: "requires_capture" });
      const [event] = await eventsOf("payment_intent.amount_capturable_updated", pi, 1);
      if (event === undefined) throw new Error("no event");
      expect(await deliver(event)).toEqual({ status: 200, outcome: "held" });
      const parts = await db.query<{ part: string; kind: string; status: string }>(
        "select part, kind, status from wallet.holds where ref_id = $1 order by part",
        [refId],
      );
      expect(parts.rows).toEqual([
        { part: "final_extra", kind: "link_auth", status: "held" },
        { part: "order", kind: "link_auth", status: "held" },
      ]);

      // Charged with the booking: 4750 + 1200 = 5950 before tax, 476 commission over both.
      await h.capture(
        { holdId: first.holdId, splits: tradeSplits(4750, 380, 250), idempotencyKey: key() },
        meta(),
      );
      expect(
        await h.capture({ holdId, splits: tradeSplits(1200, 96), idempotencyKey: key() }, meta()),
      ).toEqual({ holdId, capturedCents: 1200 });
      expect(await balanceOf("platform_commission_revenue", refId)).toBe(-commissionFor(5950, 800));
      const points = await db.query(
        "select 1 from wallet.points_entries where user_id = $1 and ref_id = $2",
        [USER, refId],
      );
      expect(points.rows).toHaveLength(0);
    });

    it("embedded: a freeze (security.block_set) closes the customer's open links and cancels their PaymentIntents at once (D-152); a redelivery is a duplicate", async () => {
      const waiting = await payLink("order", 1600);
      const challenged = await payLink("order", 1700);
      await confirmWith(challenged.pi, "pm_card_authenticationRequired").catch(() => undefined);
      const event = buildEnvelope(
        authSecurityEvents["security.block_set"],
        {
          data: { subjectType: "user", subjectId: USER, kind: "frozen", cause: "not_me" },
          correlationId: uuidv7(),
          idempotencyKey: key(),
          actor: { kind: "user", id: USER },
        },
        () => Date.now(),
      );
      expect(await he.handleEvent(event)).toBe("processed");
      for (const frozen of [waiting, challenged]) {
        expect((await api.get(`/v1/payment_intents/${frozen.pi}`))["status"]).toBe("canceled");
        const st = await db.query<{ status: string }>(
          "select status from wallet.payment_links where ref_id = $1",
          [frozen.refId],
        );
        expect(st.rows[0]?.status).toBe("expired");
        await expect(session(frozen.refId)).rejects.toMatchObject({ code: "LINK_EXPIRED" });
      }
      expect(await he.handleEvent(event)).toBe("duplicate");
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
      expect(await cardsOf(USER)).toEqual([]);
    });

    // Last, because Stripe may need 10 minutes before an account made with its v1 API can be read
    // with v2 (docs.stripe.com/connect/accounts-v2/migrate-integration): the tests above use some
    // of them. The one account here with nothing left to give is the trade's, made with v1.
    it(
      "a finished payout account reads `ready` (D-256): the trade's, with every requirement met",
      { timeout: 11 * 60_000 },
      async () => {
        const accountId = finishedAccount ?? "";
        expect(accountId, "the trades booking above made no account").not.toBe("");
        // Finished by the v1 API's own word first, which needs no wait: a field Stripe still asks
        // for is named here (names only; the account is made up).
        const v1 = (await api.get(`/v1/accounts/${accountId}`)) as {
          payouts_enabled: boolean;
          requirements: Record<"currently_due" | "past_due" | "pending_verification", string[]> & {
            disabled_reason: string | null;
            errors: { code: string; requirement: string }[];
          };
        };
        const due = v1.requirements;
        expect(
          {
            payouts: v1.payouts_enabled,
            due: [...due.currently_due, ...due.past_due, ...due.pending_verification],
            disabled: due.disabled_reason,
            errors: due.errors.map((e) => `${e.requirement} ${e.code}`),
          },
          "the test's account is not finished",
        ).toEqual({ payouts: true, due: [], disabled: null, errors: [] });
        const until = Date.now() + 10 * 60_000;
        let said: RecipientAccount | undefined;
        while (said === undefined) {
          said = await deps.stripe
            .getRecipientAccount({ accountId })
            .catch(async (error: unknown) => {
              // Only Stripe's own "not yet" is waited for.
              if (
                !(error instanceof StripeError) ||
                error.stripeCode !== "account_not_yet_compatible_with_v2" ||
                Date.now() > until
              )
                throw error;
              await new Promise((resolve) => setTimeout(resolve, 15_000));
              return undefined;
            });
        }
        // What Stripe calls each thing it asks for, which the wallet never reads.
        const whole = await fetch(
          `https://api.stripe.com/v2/core/accounts/${accountId}?include[0]=requirements`,
          {
            headers: {
              authorization: `Bearer ${stripeKey}`,
              "stripe-version": STRIPE_V2_API_VERSION,
            },
            signal: AbortSignal.timeout(20_000),
          },
        );
        const { requirements } = await whole.json<{
          requirements?: { entries?: { description?: string }[] | null } | null;
        }>();
        const asked = requirements?.entries?.map((entry) => entry.description);
        expect(
          payoutSetup(said),
          `Stripe said ${JSON.stringify(said)} and asks for ${JSON.stringify(asked)}`,
        ).toEqual({ state: "ready" });
      },
    );
  },
);
