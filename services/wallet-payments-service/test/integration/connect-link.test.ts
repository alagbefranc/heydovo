import type { RpcStub } from "@heydovo/sdk";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";

import { hyperdriveConnect, postgresStore } from "../../src/db";
import { createHandlers } from "../../src/handlers";
import { uuidv7 } from "../../src/lib/ids";
import { createLogger } from "../../src/lib/logger";
import { payoutEmailFrom } from "../../src/vendor-service";
import { fakeStripe } from "../fake-stripe";
import { harness } from "../helpers";
import type { Integration } from "./global-setup";
import { seedDb, storeWithOwner } from "./support";

/**
 * A store owner's bank set-up link up to Stripe, for real (D-126, D-248): vendor-service's real
 * Worker answers the owner's email from Supabase Auth over the real VENDOR_SERVICE binding, and the
 * wallet as Wrangler bundles it, called at its VendorPortalApi door as api-gateway calls it, makes
 * nothing when it has none. No call here reaches Stripe: the presses at once have a stand-in for it
 * alone. The whole flow, with Stripe's test mode, is in stripe.test.ts.
 */

const setup: Integration = inject("integration");

if (setup.skip !== undefined) {
  describe("a store owner's bank set-up link, up to Stripe", () => {
    it.skip(`not run: ${setup.skip}`, () => undefined);
  });
}

describe.skipIf(setup.skip !== undefined)("a store owner's bank set-up link, up to Stripe", () => {
  if (setup.skip !== undefined) return;
  const bindings = env as unknown as {
    HYPERDRIVE: Hyperdrive;
    VENDOR_SERVICE: unknown;
    WALLET_PORTAL: {
      createConnectOnboardingLink(input: unknown, meta: unknown): Promise<unknown>;
    };
  };
  let db: Awaited<ReturnType<typeof seedDb>>;
  beforeAll(async () => {
    db = await seedDb(setup.seedDb);
  });
  afterAll(async () => {
    await db.end();
  });

  const logs: string[] = [];
  const email = payoutEmailFrom(bindings.VENDOR_SERVICE as RpcStub, (correlationId) =>
    createLogger({
      service: "wallet-payments-service",
      correlationId,
      sink: (line) => logs.push(line),
    }),
  );

  it("vendor-service answers the owner's confirmed email, and none of it is logged", async () => {
    const store = await storeWithOwner(db, setup);
    expect(await email(store.vendorId, uuidv7())).toBe(store.email);
    expect(logs).toEqual([]);
  });

  it.each([
    // The session was made while the store was open: vendor-service has it as it is now.
    ["a store closed since the owner signed in", "FORBIDDEN", { status: "closed" as const }],
    ["an owner whose email is not confirmed", "UNAVAILABLE", { confirmed: false }],
  ])("%s: %s, and nothing is written", async (_, code, options) => {
    const { vendorId } = await storeWithOwner(db, setup, options);
    const idempotencyKey = `it-${uuidv7()}`;
    // The refusal's code. Caught on the RPC promise itself, as in vendor-reads.test.ts.
    const answer = await bindings.WALLET_PORTAL.createConnectOnboardingLink(
      {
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
        idempotencyKey,
      },
      { correlationId: uuidv7() },
    ).catch((error: unknown) => (error as { code?: string }).code ?? String(error));
    expect(answer).toBe(code);
    const written = await db.query(
      `select 1 from wallet.connect_accounts where vendor_id = $1
       union all select 1 from wallet.idempotency where idempotency_key = $2
       union all select 1 from wallet.outbox where envelope::text like '%' || $1::text || '%'`,
      [vendorId, idempotencyKey],
    );
    expect(written.rowCount).toBe(0);
  });

  it("ten first presses at once, each given another account: one row, the owner told once, every link for that row's account", async () => {
    const t = harness();
    const { stripe, accountLinks } = fakeStripe();
    let made = 0;
    let letGo: () => void = () => undefined;
    const allAsked = new Promise<void>((resolve) => (letGo = resolve));
    // Worse than Stripe, which answers one key with one account. Nobody is answered before all ten
    // have asked, so all ten write at the same time.
    stripe.createRecipientAccount = async () => {
      made += 1;
      const id = `acct_it${String(made)}${uuidv7().replaceAll("-", "")}`;
      if (made === 10) letGo();
      await allAsked;
      return { id };
    };
    const h = createHandlers({
      ...t.deps,
      now: () => Date.now(),
      store: postgresStore(hyperdriveConnect(bindings.HYPERDRIVE)),
      stripe,
      payoutEmail: email,
    });
    const { vendorId } = await storeWithOwner(db, setup);
    const id = uuidv7();
    const twoFactorAt = new Date(Date.now() - 60_000).toISOString();
    const press = (idempotencyKey: string) =>
      h.createConnectOnboardingLink(
        {
          actor: {
            kind: "vendor",
            id,
            vendorId,
            role: "owner",
            locationIds: [],
            vendorStatus: "approved",
            via: "portal",
          },
          twoFactorAt,
          idempotencyKey,
        },
        { correlationId: uuidv7() },
      );
    // Four of them are one press, sent again before its answer came.
    const again = `it-${uuidv7()}`;
    await Promise.all(
      Array.from({ length: 10 }, (_, n) => press(n < 4 ? again : `it-${uuidv7()}`)),
    );
    const rows = await db.query(
      "select stripe_account_id as id from wallet.connect_accounts where vendor_id = $1",
      [vendorId],
    );
    expect(rows.rowCount).toBe(1);
    const account = (rows.rows[0] as { id: string }).id;
    expect(accountLinks.map((link) => link.accountId)).toEqual(Array(10).fill(account));
    const told = await db.query(
      `select 1 from wallet.outbox where envelope->>'type' = 'payout_account.changed'
       and envelope->'data'->>'vendorId' = $1`,
      [vendorId],
    );
    expect(told.rowCount).toBe(1);
  });
});
