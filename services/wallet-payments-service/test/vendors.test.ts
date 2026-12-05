import { describe, expect, it } from "vitest";

import { isBalanced } from "../src/ledger";
import { userServiceEvents } from "@heydovo/contracts";
import { buildEnvelope } from "@heydovo/sdk";

import { uuidv7 } from "../src/lib/ids";
import { harness, key, meta, NOW, placeHold, splits, USER, VENDOR, withCard } from "./helpers";
import type { Harness } from "./helpers";

const DAY = 86_400_000;
const actor = (over: Record<string, unknown> = {}) => ({
  kind: "vendor" as const,
  id: uuidv7(),
  vendorId: VENDOR,
  role: "owner" as const,
  locationIds: [],
  vendorStatus: "approved" as const,
  via: "portal" as const,
  ...over,
});
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

async function sale(t: Harness, subtotal = 4000) {
  const s = splits({ itemsSubtotalCents: subtotal, commissionCents: subtotal / 20 });
  const { holdId, refId } = await placeHold(t, { amountCents: subtotal + 250 + 133 + 799 });
  await t.h.capture({ holdId, splits: s, idempotencyKey: key() }, meta());
  return refId;
}

describe("payouts (§13): what is due after the dispute buffer, once per vendor and period", () => {
  it("pays the vendor payable older than 7 days, less open chargebacks, once; then nothing is owed", async () => {
    const t = harness();
    withCard(t);
    t.db.seed.connect(VENDOR, "acct_fakeVENDOR01");
    await sale(t, 4000);
    t.advance(3 * DAY);
    await sale(t, 2000); // too recent at the period's cut-off
    const period = { from: day(NOW - DAY), to: day(NOW + 3 * DAY) };
    await expect(t.h.runPayouts({ period, idempotencyKey: key() }, meta())).rejects.toMatchObject({
      code: "CONFLICT",
    });
    t.advance(8 * DAY);
    // The cut-off is the period's end less 7 days: only the first sale (3800 owed) is due.
    const out = await t.h.runPayouts(
      { period: { from: day(NOW - DAY), to: day(NOW + DAY) }, idempotencyKey: key() },
      meta(),
    );
    expect(out).toEqual({ workflowId: `payouts:${day(NOW - DAY)}:${day(NOW + DAY)}` });
    expect(t.stripe.transfers).toEqual([
      expect.objectContaining({ destination: "acct_fakeVENDOR01", amount: 3800 }),
    ]);
    await t.h.runPayouts(
      { period: { from: day(NOW - DAY), to: day(NOW + DAY) }, idempotencyKey: key() },
      meta(),
    );
    expect(t.stripe.transfers).toHaveLength(1);
    expect(t.db.balanceOf(`vendor_payable:${VENDOR}`)).toBe(-1900);
    expect(t.db.eventsOf("payout.sent")).toHaveLength(1);
    expect(isBalanced(t.db.allLines())).toBe(true);
  });

  it("more vendors than one page: the run pages on, so a vendor past the first 500 is paid too", async () => {
    const t = harness();
    withCard(t);
    t.db.seed.connect(VENDOR, "acct_fakeVENDOR01");
    // 500 vendors whose ids sort before VENDOR's, each with a payable already settled.
    const lines = Array.from({ length: 500 }, (_, i) => {
      const account = `vendor_payable:0000${String(i).padStart(4, "0")}-0000-7000-8000-000000000000`;
      return [
        { account, amountCents: 100 },
        { account, amountCents: -100 },
      ];
    }).flat();
    t.db.state.posts.push({
      id: uuidv7(),
      kind: "adjustment",
      entryKey: "settled-vendors",
      lines,
      createdAt: new Date(NOW - 30 * DAY),
    });
    await sale(t, 4000);
    t.advance(9 * DAY);
    await t.h.runPayouts(
      { period: { from: day(NOW - DAY), to: day(NOW + DAY) }, idempotencyKey: key() },
      meta(),
    );
    expect(t.stripe.transfers).toEqual([
      expect.objectContaining({ destination: "acct_fakeVENDOR01", amount: 3800 }),
    ]);
  });

  it("no payout account yet, or nothing due: nothing is sent; a failed transfer is retried by the next run", async () => {
    const t = harness();
    withCard(t);
    await sale(t);
    t.advance(10 * DAY);
    const period = { from: day(NOW - DAY), to: day(NOW + DAY) };
    await t.h.runPayouts({ period, idempotencyKey: key() }, meta());
    expect(t.stripe.transfers).toHaveLength(0);
    t.db.seed.connect(VENDOR, "acct_fakeVENDOR01");
    t.stripe.failNext("createTransfer", "unavailable");
    await t.h.runPayouts({ period, idempotencyKey: key() }, meta());
    expect(t.db.eventsOf("payout.failed")).toHaveLength(1);
    await t.h.runPayouts({ period, idempotencyKey: key() }, meta());
    expect(t.stripe.transfers.map((x) => x.amount)).toEqual([3800]);
  });

  it("a failed transfer logs Stripe's short code and failure kind, so a failure can be diagnosed", async () => {
    const t = harness();
    withCard(t);
    await sale(t);
    t.advance(10 * DAY);
    t.db.seed.connect(VENDOR, "acct_fakeVENDOR01");
    t.stripe.failNext("createTransfer", "invalid", "balance_insufficient");
    await t.h.runPayouts(
      { period: { from: day(NOW - DAY), to: day(NOW + DAY) }, idempotencyKey: key() },
      meta(),
    );
    const line = t.logs.find((l) => l.includes("payout_transfer_failed"));
    expect(line).toContain('"reason":"balance_insufficient"');
    expect(line).toContain('"failure":"invalid"');
  });
});

describe("payouts never pay twice (review High 1)", () => {
  it("a failed payout is settled first, for what is due now; the later period then owes nothing twice", async () => {
    const t = harness();
    withCard(t);
    t.db.seed.connect(VENDOR, "acct_fakeVENDOR01");
    await sale(t, 4000); // 3800 owed
    t.advance(10 * DAY);
    const periodA = { from: day(NOW - DAY), to: day(NOW + DAY) };
    t.stripe.failNext("createTransfer", "unavailable");
    await t.h.runPayouts({ period: periodA, idempotencyKey: key() }, meta());
    expect(t.db.eventsOf("payout.failed")).toHaveLength(1);
    await sale(t, 2000); // 1900 owed
    t.advance(10 * DAY);
    const periodB = { from: day(NOW + 2 * DAY), to: day(NOW + 12 * DAY) };
    await t.h.runPayouts({ period: periodB, idempotencyKey: key() }, meta());
    await t.h.runPayouts({ period: periodA, idempotencyKey: key() }, meta());
    await t.h.runPayouts({ period: periodB, idempotencyKey: key() }, meta());
    // The unsettled payout of period A carries everything due at B's run (3800 + 1900), once.
    expect(t.stripe.transfers.map((x) => x.amount)).toEqual([5700]);
    expect(t.db.balanceOf(`vendor_payable:${VENDOR}`)).toBe(0);
    expect(isBalanced(t.db.allLines())).toBe(true);
  });

  it("a transfer Stripe made whose answer was lost is found, not sent again, even past the key's 24 hours", async () => {
    const t = harness();
    withCard(t);
    t.db.seed.connect(VENDOR, "acct_fakeVENDOR01");
    await sale(t, 4000);
    t.advance(10 * DAY);
    const period = { from: day(NOW - DAY), to: day(NOW + DAY) };
    t.stripe.loseNextAnswer("createTransfer");
    await t.h.runPayouts({ period, idempotencyKey: key() }, meta());
    expect(t.db.eventsOf("payout.failed")).toHaveLength(1);
    t.stripe.forgetKeys();
    t.advance(3 * DAY);
    await t.h.runPayouts({ period, idempotencyKey: key() }, meta());
    const later = { from: day(NOW + 2 * DAY), to: day(NOW + 3 * DAY) };
    await t.h.runPayouts({ period: later, idempotencyKey: key() }, meta());
    expect(t.stripe.transfers.map((x) => x.amount)).toEqual([3800]);
    expect(t.db.eventsOf("payout.sent")).toHaveLength(1);
    expect(t.db.balanceOf(`vendor_payable:${VENDOR}`)).toBe(0);
  });

  it("an unsettled payout is retried for what is due now, never its stale larger amount", async () => {
    const t = harness();
    withCard(t);
    t.db.seed.connect(VENDOR, "acct_fakeVENDOR01");
    const refId = await sale(t, 4000);
    t.advance(10 * DAY);
    const period = { from: day(NOW - DAY), to: day(NOW + DAY) };
    t.stripe.failNext("createTransfer", "invalid");
    await t.h.runPayouts({ period, idempotencyKey: key() }, meta());
    await t.h.refund(
      {
        refType: "order",
        refId,
        amountCents: 1000,
        reasonKind: "vendor_declined",
        reason: "out of stock",
        idempotencyKey: key(),
      },
      meta(),
    );
    await t.h.runPayouts({ period, idempotencyKey: key() }, meta());
    expect(t.stripe.transfers.map((x) => x.amount)).toEqual([2800]);
    expect(t.db.balanceOf(`vendor_payable:${VENDOR}`)).toBe(0);
  });
});

describe("vendor portal reads (D-028, D-047): the actor's own vendor, owner and manager", () => {
  it("earnings and statement for the period; staff refused; a paused vendor still reads", async () => {
    const t = harness();
    withCard(t);
    await sale(t, 4000);
    const period = { from: day(NOW), to: day(NOW) };
    expect(await t.h.getVendorEarnings({ actor: actor(), period }, meta())).toMatchObject({
      salesCents: 4000,
      commissionCents: 200,
      heldCents: 3800,
      paidCents: 0,
    });
    expect(
      await t.h.getVendorEarnings(
        { actor: actor({ role: "manager", vendorStatus: "paused" }), period },
        meta(),
      ),
    ).toMatchObject({ salesCents: 4000 });
    await expect(
      t.h.getVendorEarnings({ actor: actor({ role: "staff" }), period }, meta()),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      t.h.getVendorEarnings({ actor: actor({ vendorStatus: "under_review" }), period }, meta()),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(
      await t.h.getVendorEarnings({ actor: actor({ vendorId: uuidv7() }), period }, meta()),
    ).toMatchObject({ salesCents: 0 });
    const csv = (await t.h.getVendorStatement(
      { actor: actor(), period, format: "csv" },
      meta(),
    )) as { csv: string };
    expect(csv.csv.split("\r\n")[1]).toContain('"4000","200"');
  });

  it("payouts list: newest first, at most 50 a page, with a cursor", async () => {
    const t = harness();
    for (let i = 0; i < 3; i += 1) {
      t.db.state.payouts.push({
        id: `0193a000-0000-7000-8000-00000000050${String(i)}`,
        vendorId: VENDOR,
        periodFrom: `2026-11-0${String(i + 1)}`,
        periodTo: `2026-11-0${String(i + 1)}`,
        amountCents: 100 * (i + 1),
        status: "sent",
        createdAt: new Date(NOW),
        sentAt: new Date(NOW),
      });
    }
    const first = (await t.h.listVendorPayouts({ actor: actor(), page: { limit: 2 } }, meta())) as {
      items: { amountCents: number }[];
      nextCursor?: string;
    };
    expect(first.items.map((p) => p.amountCents)).toEqual([300, 200]);
    const next = (await t.h.listVendorPayouts(
      { actor: actor(), page: { limit: 2, cursor: first.nextCursor } },
      meta(),
    )) as { items: { amountCents: number }[]; nextCursor?: string };
    expect(next.items.map((p) => p.amountCents)).toEqual([100]);
    expect(next.nextCursor).toBeUndefined();
  });
});

describe("payout account (D-036): owner only, a 2FA in the last 10 minutes", () => {
  it("fails closed until vendor-service can give the owner's contact email: nothing at Stripe, nothing written", async () => {
    const t = harness();
    const fresh = () => new Date(t.now() - 60_000).toISOString();
    await expect(
      t.h.createConnectOnboardingLink(
        { actor: actor({ role: "manager" }), twoFactorAt: fresh(), idempotencyKey: key() },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      t.h.createConnectOnboardingLink(
        {
          actor: actor(),
          twoFactorAt: new Date(t.now() - 11 * 60_000).toISOString(),
          idempotencyKey: key(),
        },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "TWO_FACTOR_REQUIRED" });
    await expect(
      t.h.createConnectOnboardingLink(
        { actor: actor(), twoFactorAt: fresh(), idempotencyKey: key() },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(t.stripe.accounts).toHaveLength(0);
    expect(t.db.eventsOf("payout_account.changed")).toHaveLength(0);
    expect(t.logs.some((l) => l.includes("connect_onboarding_unavailable"))).toBe(true);
  });

  // Stand-in for vendor-service's contact method until it exists (D-126; docs/PENDING.md).
  it("with the owner's contact email: one recipient account carrying it, an onboarding link; payout_account.changed once", async () => {
    const t = harness({ payoutEmail: () => Promise.resolve("owner@example.com") });
    const fresh = () => new Date(t.now() - 60_000).toISOString();
    const a = (await t.h.createConnectOnboardingLink(
      {
        actor: actor({ vendorStatus: "under_review" }),
        twoFactorAt: fresh(),
        idempotencyKey: key(),
      },
      meta(),
    )) as { url: string };
    expect(a.url.startsWith("https://connect.stripe.com/")).toBe(true);
    await t.h.createConnectOnboardingLink(
      { actor: actor(), twoFactorAt: fresh(), idempotencyKey: key() },
      meta(),
    );
    expect(t.stripe.accounts.map((a) => a.contactEmail)).toEqual(["owner@example.com"]);
    expect(t.db.eventsOf("payout_account.changed")).toHaveLength(1);
  });
});

describe("the ledger for finance (getLedger)", () => {
  it("filters by ref and by vendor, pages with a cursor", async () => {
    const t = harness();
    withCard(t);
    const refId = await sale(t);
    await sale(t);
    const all = (await t.h.getLedger(
      { filter: { refType: "order", refId }, page: { limit: 100 } },
      meta(),
    )) as { items: { amountCents: number }[] };
    expect(all.items.reduce((a, e) => a + e.amountCents, 0)).toBe(0);
    const vendor = (await t.h.getLedger(
      { filter: { vendorId: VENDOR }, page: { limit: 1 } },
      meta(),
    )) as { items: unknown[]; nextCursor?: string };
    expect(vendor.items).toHaveLength(1);
    const rest = (await t.h.getLedger(
      { filter: { vendorId: VENDOR }, page: { limit: 5, cursor: vendor.nextCursor } },
      meta(),
    )) as { items: unknown[] };
    expect(rest.items).toHaveLength(1);
  });
});

describe("compensateVendor (D-022): the prepared items, once, never above what the order held", () => {
  it("posts refund_expense to vendor_payable once; above the hold refused", async () => {
    const t = harness();
    withCard(t);
    const { refId } = await placeHold(t);
    const input = {
      refType: "order" as const,
      refId,
      vendorId: VENDOR,
      reasonKind: "over_cap_cancel" as const,
    };
    await expect(
      t.h.compensateVendor({ ...input, amountCents: 5183, idempotencyKey: key() }, meta()),
    ).rejects.toMatchObject({ code: "REFUND_EXCEEDS_PAID" });
    await t.h.compensateVendor({ ...input, amountCents: 3800, idempotencyKey: key() }, meta());
    await expect(
      t.h.compensateVendor({ ...input, amountCents: 3800, idempotencyKey: key() }, meta()),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(t.db.balanceOf("refund_expense")).toBe(3800);
    await expect(
      t.h.compensateVendor(
        { ...input, refId: uuidv7(), amountCents: 1, idempotencyKey: key() },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

describe("no prepaid wallet (D-089): the old methods answer as a wallet that holds nothing", () => {
  it("getBalance is zero, a top-up is refused, closing refunds nothing and waits for open holds", async () => {
    const t = harness();
    withCard(t);
    expect(await t.h.getBalance({ userId: USER }, meta())).toEqual({
      balanceCents: 0,
      availableCents: 0,
    });
    await expect(
      t.h.createTopUpLink({ userId: USER, amountCents: 1000, idempotencyKey: key() }, meta()),
    ).rejects.toMatchObject({ code: "LIMIT_EXCEEDED" });
    const { holdId } = await placeHold(t);
    await expect(
      t.h.closeWallet({ userId: USER, idempotencyKey: key() }, meta()),
    ).rejects.toMatchObject({ code: "OPEN_HOLDS" });
    await t.h.release({ holdId, idempotencyKey: key() }, meta());
    expect(await t.h.closeWallet({ userId: USER, idempotencyKey: key() }, meta())).toEqual({
      refundedCents: 0,
      remainderCents: 0,
    });
  });
});

describe("erasure and points expiry (§22, D-089 item 7, D-091)", () => {
  const closed = (userId: string) =>
    buildEnvelope(userServiceEvents["user.closed"], {
      correlationId: uuidv7(),
      idempotencyKey: `user.closed:${userId}`,
      actor: { kind: "system" },
      data: {
        userId,
        mode: "delete",
        closedAt: new Date(NOW).toISOString(),
        erasureDueAt: new Date(NOW + 30 * DAY).toISOString(),
      },
    });

  it("user.closed deletes the Stripe customer, erases the Vault, cancels the points, answers once", async () => {
    const t = harness();
    withCard(t);
    t.db.seed.points({
      id: uuidv7(),
      userId: USER,
      kind: "earn",
      points: 4,
      entryKey: "seed",
      availableAt: new Date(NOW),
      createdAt: new Date(NOW),
    });
    const event = closed(USER);
    expect(await t.h.handleEvent(event)).toBe("processed");
    await expect(
      t.h.handleEvent({ ...event, data: { userId: "not-a-user" } }),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    expect(await t.h.handleEvent(event)).toBe("duplicate");
    expect(t.stripe.deletedCustomers).toHaveLength(1);
    expect(t.db.state.cards).toHaveLength(0);
    expect(await t.h.pointsOf(USER)).toEqual({ available: 0, arriving: 0 });
    expect(t.db.eventsOf("privacy.erasure_completed")).toHaveLength(1);
  });

  it("a retry after Stripe already deleted the customer still answers (review Medium 9)", async () => {
    const t = harness();
    withCard(t);
    const event = closed(USER);
    const real = t.stripe.stripe;
    // Stripe deletes the customer, then the database is lost before the erasure is recorded.
    t.deps.stripe = {
      ...real,
      deleteCustomer: async (id) => {
        await real.deleteCustomer(id);
        t.db.failNextTx();
      },
    };
    await expect(t.h.handleEvent(event)).rejects.toBeDefined();
    t.deps.stripe = real;
    expect(t.stripe.deletedCustomers).toHaveLength(1);
    expect(await t.h.handleEvent(event)).toBe("processed");
    expect(t.db.eventsOf("privacy.erasure_completed")).toHaveLength(1);
  });

  it("points expire only after 12 months without a completed order", async () => {
    const t = harness();
    withCard(t);
    await sale(t, 20000);
    t.advance(360 * DAY);
    await t.h.runDaily(uuidv7());
    expect((await t.h.pointsOf(USER)).available).toBe(2);
    t.advance(10 * DAY);
    await t.h.runDaily(uuidv7());
    await t.h.runDaily(uuidv7());
    expect(await t.h.pointsOf(USER)).toEqual({ available: 0, arriving: 0 });
  });
});
