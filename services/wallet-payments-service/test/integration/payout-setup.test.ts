import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";

import { hyperdriveConnect, postgresStore } from "../../src/db";
import { createHandlers } from "../../src/handlers";
import { uuidv7 } from "../../src/lib/ids";
import { fakeStripe } from "../fake-stripe";
import { harness } from "../helpers";
import type { Integration } from "./global-setup";
import { seedDb } from "./support";

/**
 * Where a store's payout set-up stands, up to Stripe, for real (D-126, D-256): the wallet as
 * Wrangler bundles it, called at its VendorPortalApi door as api-gateway calls it, and the store's
 * own row read from Postgres as `svc_wallet_app` under RLS. No call here reaches Stripe: where a
 * store has an account, a stand-in answers for it. Stripe's test mode is in stripe.test.ts.
 */

const setup: Integration = inject("integration");

if (setup.skip !== undefined) {
  describe("where a store's payout set-up stands", () => {
    it.skip(`not run: ${setup.skip}`, () => undefined);
  });
}

describe.skipIf(setup.skip !== undefined)("where a store's payout set-up stands", () => {
  if (setup.skip !== undefined) return;
  const bindings = env as unknown as {
    HYPERDRIVE: Hyperdrive;
    WALLET_PORTAL: { getPayoutSetup(input: unknown, meta: unknown): Promise<unknown> };
  };
  let db: Awaited<ReturnType<typeof seedDb>>;
  beforeAll(async () => {
    db = await seedDb(setup.seedDb);
  });
  afterAll(async () => {
    await db.end();
  });

  const actor = (vendorId: string, role = "owner", vendorStatus = "approved") => ({
    kind: "vendor",
    id: uuidv7(),
    vendorId,
    role,
    locationIds: [],
    vendorStatus,
    via: "portal",
  });
  // The refusal's code. Caught on the RPC promise itself, as in vendor-reads.test.ts.
  const askWorker = (who: ReturnType<typeof actor>) =>
    bindings.WALLET_PORTAL.getPayoutSetup({ actor: who }, { correlationId: uuidv7() }).catch(
      (error: unknown) => (error as { code?: string }).code ?? String(error),
    );
  async function storeWithAccount() {
    const vendorId = uuidv7();
    const accountId = `acct_it${uuidv7().replaceAll("-", "")}`;
    await db.query(
      "insert into wallet.connect_accounts (vendor_id, stripe_account_id) values ($1, $2)",
      [vendorId, accountId],
    );
    return { vendorId, accountId };
  }

  it("the Worker: a store with no account is not_started for its owner, before approval too; nobody else may ask", async () => {
    const vendorId = uuidv7();
    for (const status of ["applied", "under_review", "approved", "paused"]) {
      expect(await askWorker(actor(vendorId, "owner", status)), status).toEqual({
        state: "not_started",
      });
    }
    // Refused by role or by the store's status, whether it has an account or not.
    const other = await storeWithAccount();
    for (const status of ["rejected", "closed"]) {
      expect(await askWorker(actor(vendorId, "owner", status)), status).toBe("FORBIDDEN");
      expect(await askWorker(actor(other.vendorId, "owner", status)), status).toBe("FORBIDDEN");
    }
    for (const role of ["manager", "staff"]) {
      expect(await askWorker(actor(vendorId, role)), role).toBe("FORBIDDEN");
      expect(await askWorker(actor(other.vendorId, role)), role).toBe("FORBIDDEN");
    }
    // Another store's owner learns nothing of a store that has one.
    expect(await askWorker(actor(uuidv7()))).toEqual({ state: "not_started" });
  });

  it("each owner's own account is the one asked of Stripe, and nothing is written", async () => {
    const [a, b] = [await storeWithAccount(), await storeWithAccount()];
    const { stripe, recipients, recipientReads } = fakeStripe();
    recipients.set(a.accountId, {
      closed: false,
      transfers: { status: "active", codes: [] },
      payouts: { status: "active", codes: [] },
      requirements: [],
      soonest: undefined,
    });
    recipients.set(b.accountId, {
      closed: false,
      transfers: { status: "restricted", codes: ["requirements_past_due"] },
      payouts: { status: "restricted", codes: ["requirements_past_due"] },
      requirements: [{ awaiting: "user", deadline: "past_due" }],
      soonest: undefined,
    });
    const h = createHandlers({
      ...harness().deps,
      store: postgresStore(hyperdriveConnect(bindings.HYPERDRIVE)),
      stripe,
    });
    const ask = (vendorId: string) =>
      h.getPayoutSetup({ actor: actor(vendorId) }, { correlationId: uuidv7() });
    const written = async () =>
      (
        await db.query<{ rows: string; keyed: string; events: string }>(
          `select (select count(*) from wallet.connect_accounts) as rows,
             (select count(*) from wallet.idempotency) as keyed,
             (select count(*) from wallet.outbox where envelope::text like any($1)) as events`,
          [[`%${a.vendorId}%`, `%${b.vendorId}%`]],
        )
      ).rows[0];

    const before = await written();
    expect(await ask(a.vendorId)).toEqual({ state: "ready" });
    expect(await ask(b.vendorId)).toEqual({ state: "action_needed" });
    expect(recipientReads.map((r) => r.accountId)).toEqual([a.accountId, b.accountId]);
    expect(await written()).toEqual(before);
  });
});
