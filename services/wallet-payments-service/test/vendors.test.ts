import { describe, expect, it, vi } from "vitest";

import { isBalanced } from "../src/ledger";
import { userServiceEvents } from "@heydovo/contracts";
import { buildEnvelope } from "@heydovo/sdk";

import { requestHash, SYSTEM } from "../src/deps";
import { uuidv7 } from "../src/lib/ids";
import { refuse } from "../src/refuse";
import { StripeError } from "../src/stripe";
import {
  harness,
  homeWeek,
  key,
  meta,
  NOW,
  OWNER_EMAIL,
  placeHold,
  splits,
  USER,
  VENDOR,
  withCard,
} from "./helpers";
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

describe("two payout runs at once pay a store once (D-223)", () => {
  const MINUTE = 60_000;
  const period = { from: day(NOW - DAY), to: day(NOW + DAY) };
  const run = (t: Harness) => t.h.runPayouts({ period, idempotencyKey: key() }, meta());
  const lessDue = (t: Harness, refId: string) =>
    t.h.refund(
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
  /** 3800 due to a store with a payout account. */
  async function due() {
    const t = harness();
    withCard(t);
    t.db.seed.connect(VENDOR, "acct_fakeVENDOR01");
    const refId = await sale(t, 4000);
    t.advance(10 * DAY);
    return { t, refId };
  }
  /** The next transfer waits at Stripe's door until `go`; `reached` resolves once it is there. */
  function holdTransfer(t: Harness) {
    const real = t.deps.stripe.createTransfer.bind(t.deps.stripe);
    const signal = () => {
      const s = { done: (): void => undefined, wait: Promise.resolve() };
      s.wait = new Promise((resolve) => {
        s.done = resolve;
      });
      return s;
    };
    const reached = signal();
    const gate = signal();
    t.deps.stripe.createTransfer = async (input) => {
      t.deps.stripe.createTransfer = real;
      reached.done();
      await gate.wait;
      return real(input);
    };
    return { reached: reached.wait, go: gate.done };
  }
  const paid = (t: Harness) => t.stripe.transfers.map((x) => x.amount);

  it("a run that finds another one paying the store leaves it alone, whatever is due by then", async () => {
    const { t, refId } = await due();
    const slow = holdTransfer(t);
    const first = run(t);
    await slow.reached;
    await lessDue(t, refId);
    await run(t);
    expect(paid(t)).toEqual([]);
    slow.go();
    await first;
    expect(paid(t)).toEqual([3800]);
    expect(t.db.eventsOf("payout.sent")).toHaveLength(1);
    // What the store was paid too much comes off its next payout.
    expect(t.db.balanceOf(`vendor_payable:${VENDOR}`)).toBe(1000);
  });

  it("a run that died while paying is taken over after 10 minutes, not before", async () => {
    const { t } = await due();
    const dead = holdTransfer(t);
    void run(t);
    await dead.reached;
    t.advance(10 * MINUTE - 1);
    await run(t);
    expect(paid(t)).toEqual([]);
    t.advance(1);
    await run(t);
    expect(paid(t)).toEqual([3800]);
    expect(t.db.eventsOf("payout.sent")).toHaveLength(1);
  });

  it("a transfer whose answer never came may still arrive: no other amount is sent for 10 minutes", async () => {
    const { t, refId } = await due();
    const real = t.deps.stripe.createTransfer.bind(t.deps.stripe);
    let arrive = () => Promise.resolve();
    t.deps.stripe.createTransfer = (input) => {
      t.deps.stripe.createTransfer = real;
      arrive = async () => {
        await real(input);
      };
      return Promise.reject(new StripeError("unavailable"));
    };
    await run(t);
    expect(t.db.eventsOf("payout.failed")).toHaveLength(1);
    await lessDue(t, refId);
    await run(t);
    expect(paid(t)).toEqual([]);
    await arrive();
    t.advance(10 * MINUTE);
    await run(t);
    expect(paid(t)).toEqual([3800]);
    expect(t.db.eventsOf("payout.sent")).toHaveLength(1);
  });

  it("a second transfer that happens all the same is logged as an error, never passed over", async () => {
    const { t, refId } = await due();
    const slow = holdTransfer(t);
    const first = run(t);
    await slow.reached;
    t.advance(10 * MINUTE);
    await lessDue(t, refId);
    await run(t);
    slow.go();
    await first;
    expect(paid(t)).toEqual([2800, 3800]);
    const line = t.logs.find((l) => l.includes("payout_sent_twice"));
    expect(line).toContain('"level":"error"');
  });

  it("Stripe refused the transfer: nothing left, so the next run pays at once, whatever is due by then", async () => {
    const { t, refId } = await due();
    t.stripe.failNext("createTransfer", "invalid");
    await run(t);
    await lessDue(t, refId);
    await run(t);
    expect(paid(t)).toEqual([2800]);
  });

  it("Stripe refused only to list transfers: one may still be on its way, so no other amount is sent", async () => {
    const { t, refId } = await due();
    const real = t.deps.stripe.createTransfer.bind(t.deps.stripe);
    let arrive = () => Promise.resolve();
    t.deps.stripe.createTransfer = (input) => {
      t.deps.stripe.createTransfer = real;
      arrive = async () => {
        await real(input);
      };
      return Promise.reject(new StripeError("unavailable"));
    };
    await run(t);
    t.stripe.failNext("transferInGroup", "invalid");
    await run(t);
    await lessDue(t, refId);
    await run(t);
    expect(paid(t)).toEqual([]);
    await arrive();
    t.advance(10 * MINUTE);
    await run(t);
    expect(paid(t)).toEqual([3800]);
  });

  it("a run that fails after another took its payout over changes nothing under it", async () => {
    const { t } = await due();
    const slow = holdTransfer(t);
    const first = run(t);
    await slow.reached;
    t.advance(10 * MINUTE);
    const taker = holdTransfer(t);
    const second = run(t);
    await taker.reached;
    t.stripe.failNext("createTransfer", "invalid");
    slow.go();
    await first;
    expect(t.db.eventsOf("payout.failed")).toEqual([]);
    await run(t);
    expect(paid(t)).toEqual([]);
    taker.go();
    await second;
    expect(paid(t)).toEqual([3800]);
    expect(t.db.eventsOf("payout.sent")).toHaveLength(1);
  });

  it("the run's key: asked again it runs nothing; for another period it is refused", async () => {
    const { t } = await due();
    const idempotencyKey = key();
    t.stripe.failNext("createTransfer", "invalid");
    const out = await t.h.runPayouts({ period, idempotencyKey }, meta());
    expect(await t.h.runPayouts({ period, idempotencyKey }, meta())).toEqual(out);
    expect(paid(t)).toEqual([]);
    await expect(
      t.h.runPayouts({ period: { ...period, to: day(NOW + 2 * DAY) }, idempotencyKey }, meta()),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });
    await run(t);
    expect(paid(t)).toEqual([3800]);
  });
});

describe("vendor portal reads (D-028, D-047): the actor's own vendor", () => {
  it("earnings and statement for the period; another vendor's sales never", async () => {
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

/** A sale charged at this moment. */
async function saleAt(t: Harness, at: string, subtotal: number) {
  const refId = await sale(t, subtotal);
  const hold = [...t.db.state.holds].find((x) => x.refId === refId);
  if (hold === undefined) throw new Error("no hold");
  hold.capturedAt = new Date(at);
}

/** The period's sales from every method that cuts days: they must agree. */
async function salesIn(t: Harness, period: { from: string; to: string }) {
  const earnings = await t.h.getVendorEarnings({ actor: actor(), period }, meta());
  const json = await t.h.getVendorStatement({ actor: actor(), period, format: "json" }, meta());
  const csv = await t.h.getVendorStatement({ actor: actor(), period, format: "csv" }, meta());
  const { salesCents, timezone } = earnings as { salesCents: number; timezone: string };
  expect(json).toMatchObject({ timezone, lines: [{ period, salesCents }] });
  expect(csv).toMatchObject({ timezone });
  expect((csv as { csv: string }).csv.split("\r\n")[1]).toContain(
    `"${period.from}","${period.to}","${String(salesCents)}"`,
  );
  return { salesCents, timezone };
}

describe("a store's days end at midnight in its own zone (the owner, 2026-12-23)", () => {
  /** Four sales of different sizes: a millisecond before `start`, at it, at `end`, one after. */
  async function around(t: Harness, start: string, end: string) {
    await saleAt(t, new Date(Date.parse(start) - 1).toISOString(), 1000);
    await saleAt(t, start, 2000);
    await saleAt(t, end, 4000);
    await saleAt(t, new Date(Date.parse(end) + 1).toISOString(), 8000);
  }
  it.each([
    [
      "a winter day",
      "America/Toronto",
      "2026-12-01",
      "2026-12-01",
      "2026-12-01T05:00:00.000Z",
      "2026-12-02T04:59:59.999Z",
    ],
    [
      "a whole month",
      "America/Toronto",
      "2026-11-01",
      "2026-11-30",
      "2026-11-01T04:00:00.000Z",
      "2026-12-01T04:59:59.999Z",
    ],
    [
      "the last month of the year",
      "America/Halifax",
      "2026-12-01",
      "2026-12-31",
      "2026-12-01T04:00:00.000Z",
      "2027-01-01T03:59:59.999Z",
    ],
    [
      "the day clocks go forward (23 hours)",
      "America/Toronto",
      "2026-03-08",
      "2026-03-08",
      "2026-03-08T05:00:00.000Z",
      "2026-03-09T03:59:59.999Z",
    ],
    [
      "the day clocks go back (25 hours)",
      "America/Toronto",
      "2026-11-01",
      "2026-11-01",
      "2026-11-01T04:00:00.000Z",
      "2026-11-02T04:59:59.999Z",
    ],
    [
      "a half-hour zone",
      "America/St_Johns",
      "2026-12-01",
      "2026-12-01",
      "2026-12-01T03:30:00.000Z",
      "2026-12-02T03:29:59.999Z",
    ],
  ])("%s", async (_, timezone, from, to, start, end) => {
    const t = harness({ vendorTimezone: () => Promise.resolve(timezone) });
    withCard(t);
    await around(t, start, end);
    // The two sales inside, and the zone they were cut in.
    expect(await salesIn(t, { from, to })).toEqual({ salesCents: 6000, timezone });
  });

  it("a sale at 23:30 on the last day of the month is that month's, though it is the 1st in UTC", async () => {
    const t = harness();
    withCard(t);
    await saleAt(t, "2026-12-01T04:30:00.000Z", 4000);
    expect((await salesIn(t, { from: "2026-11-01", to: "2026-11-30" })).salesCents).toBe(4000);
    expect((await salesIn(t, { from: "2026-12-01", to: "2026-12-31" })).salesCents).toBe(0);
  });

  it("the zone is vendor-service's for the actor's own store, one for the whole store; one sent by a page is refused", async () => {
    const t = harness({ vendorTimezone: () => Promise.resolve("America/Halifax") });
    const period = { from: "2026-12-01", to: "2026-12-01" };
    // A manager of one location gets the store's zone, not that location's.
    const manager = actor({ role: "manager", locationIds: [uuidv7()] });
    expect(await t.h.getVendorEarnings({ actor: manager, period }, meta())).toMatchObject({
      timezone: "America/Halifax",
    });
    expect(t.zonesAsked).toEqual([VENDOR]);
    const timezone = "America/Vancouver";
    for (const work of [
      t.h.getVendorEarnings({ actor: actor(), period, timezone }, meta()),
      t.h.getVendorStatement({ actor: actor(), period, format: "json", timezone }, meta()),
      t.h.listVendorPayouts({ actor: actor(), period, timezone }, meta()),
    ]) {
      await expect(work).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    }
    expect(t.zonesAsked).toEqual([VENDOR]);
  });

  it.each([
    ["vendor-service does not answer", () => Promise.reject(refuse("UNAVAILABLE"))],
    ["a zone this runtime does not know", () => Promise.resolve("America/Nowhere")],
  ])("%s: UNAVAILABLE, never figures cut in UTC", async (_, vendorTimezone) => {
    const t = harness({ vendorTimezone });
    withCard(t);
    await sale(t, 4000);
    const period = { from: day(NOW), to: day(NOW) };
    for (const work of [
      t.h.getVendorEarnings({ actor: actor(), period }, meta()),
      t.h.getVendorStatement({ actor: actor(), period, format: "json" }, meta()),
      t.h.getVendorStatement({ actor: actor(), period, format: "csv" }, meta()),
    ]) {
      await expect(work).rejects.toMatchObject({ code: "UNAVAILABLE" });
    }
    // The payouts list compares the payouts' own dates: it needs no zone.
    await expect(t.h.listVendorPayouts({ actor: actor(), period }, meta())).resolves.toEqual({
      items: [],
    });
  });

  it("the payout run is unchanged: its period still ends at midnight UTC, and it asks for no zone", async () => {
    const t = harness();
    withCard(t);
    t.db.seed.connect(VENDOR, "acct_fakeVENDOR01");
    const at = (iso: string) => {
      t.advance(Date.parse(iso) - t.now());
    };
    at("2026-11-30T23:59:59.999Z");
    await sale(t, 4000);
    // The evening of 30 November in Toronto, 1 December in UTC: the next period's, as before.
    at("2026-12-01T00:00:00.000Z");
    await sale(t, 2000);
    at("2026-12-10T12:00:00.000Z");
    await t.h.runPayouts(
      { period: { from: "2026-11-01", to: "2026-11-30" }, idempotencyKey: key() },
      meta(),
    );
    expect(t.stripe.transfers.map((x) => x.amount)).toEqual([3800]);
    expect(t.zonesAsked).toEqual([]);
  });
});

describe("who reads the store's money (docs/AUTH.md §7; the owner, 2026-12-23)", () => {
  // This week, which every reader may ask for; a manager nothing else (below).
  const period = homeWeek("America/Toronto", NOW);
  const reads = {
    getVendorEarnings: (t: Harness, a: ReturnType<typeof actor>) =>
      t.h.getVendorEarnings({ actor: a, period }, meta()),
    getVendorStatement: (t: Harness, a: ReturnType<typeof actor>) =>
      t.h.getVendorStatement({ actor: a, period, format: "json" }, meta()),
    listVendorPayouts: (t: Harness, a: ReturnType<typeof actor>) =>
      t.h.listVendorPayouts({ actor: a }, meta()),
  };
  const mayRead = {
    getVendorEarnings: ["owner", "manager"],
    getVendorStatement: ["owner"],
    listVendorPayouts: ["owner"],
  };

  for (const name of Object.keys(reads) as (keyof typeof reads)[]) {
    it(`${name}: ${mayRead[name].join(" and ")}, of an approved, paused or closed store (D-047)`, async () => {
      for (const role of ["owner", "manager", "staff"]) {
        for (const vendorStatus of [
          "approved",
          "paused",
          "closed",
          "applied",
          "under_review",
          "rejected",
        ]) {
          const t = harness();
          const may =
            mayRead[name].includes(role) && ["approved", "paused", "closed"].includes(vendorStatus);
          const outcome = await reads[name](t, actor({ role, vendorStatus })).then(
            () => "read",
            (error: unknown) => (error as { code: string }).code,
          );
          expect(outcome, `${role} of a ${vendorStatus} store`).toBe(may ? "read" : "FORBIDDEN");
          // Refused before vendor-service is asked anything.
          if (!may) expect(t.zonesAsked).toEqual([]);
        }
      }
    });
  }

  it("a manager's earnings leave out what was paid out; an owner's have it", async () => {
    const t = harness();
    t.db.state.payouts.push({
      id: uuidv7(),
      vendorId: VENDOR,
      periodFrom: "2026-12-01",
      periodTo: "2026-12-07",
      amountCents: 2500,
      status: "sent",
      createdAt: new Date(NOW),
      sentAt: new Date(NOW),
    });
    const owner = await t.h.getVendorEarnings({ actor: actor(), period }, meta());
    expect(owner).toMatchObject({ paidCents: 2500 });
    const manager = await t.h.getVendorEarnings(
      { actor: actor({ role: "manager" }), period },
      meta(),
    );
    expect(manager).toMatchObject({ salesCents: 0, heldCents: 0 });
    expect(manager).not.toHaveProperty("paidCents");
  });
});

describe("a manager reads this week's earnings alone (the owner, 2026-12-23)", () => {
  const manager = actor({ role: "manager" });
  /** The read's outcome at that moment, and whether anything was read of the wallet's database. */
  async function ask(at: string, period: { from: string; to: string }, who = manager) {
    const t = harness();
    t.advance(Date.parse(at) - t.now());
    const tx = vi.spyOn(t.deps.store, "tx");
    const outcome = await t.h.getVendorEarnings({ actor: who, period }, meta()).then(
      () => "read",
      (error: unknown) => (error as { code: string }).code,
    );
    return { outcome, looked: tx.mock.calls.length > 0 };
  }
  const span = (from: string, to: string) => ({ from, to });
  // Wednesday 23 December, 14:00 in Toronto; then 20:00 there, already the 24th in UTC.
  const AFTERNOON = "2026-12-23T19:00:00.000Z";
  const EVENING = "2026-12-24T01:00:00.000Z";

  it.each([
    ["Monday to today", AFTERNOON, span("2026-12-21", "2026-12-23")],
    ["in the evening, when Home sends UTC's date", EVENING, span("2026-12-21", "2026-12-24")],
    ["Sunday evening, all of it", "2026-12-28T02:00:00.000Z", span("2026-12-21", "2026-12-28")],
    ["Monday morning", "2026-12-28T14:00:00.000Z", span("2026-12-28", "2026-12-28")],
    ["the widest: 7 days back to tomorrow", AFTERNOON, span("2026-12-16", "2026-12-24")],
    ["the widest, on the store's date and not UTC's", EVENING, span("2026-12-16", "2026-12-24")],
    ["over the change of the clocks", "2026-11-04T17:00:00.000Z", span("2026-10-28", "2026-11-05")],
  ])("%s: read", async (_, at, period) => {
    expect(await ask(at, period)).toEqual({ outcome: "read", looked: true });
  });

  it.each([
    ["last month, the statement's own", AFTERNOON, span("2026-11-01", "2026-11-30")],
    ["this month so far", AFTERNOON, span("2026-12-01", "2026-12-23")],
    ["one day of last month", AFTERNOON, span("2026-11-30", "2026-11-30")],
    ["years, to work out what was paid", AFTERNOON, span("2024-01-01", "2026-12-23")],
    ["from 8 days back", AFTERNOON, span("2026-12-15", "2026-12-23")],
    ["from 8 days back on the store's date", EVENING, span("2026-12-15", "2026-12-24")],
    ["to the day after tomorrow", AFTERNOON, span("2026-12-21", "2026-12-25")],
    ["to UTC's tomorrow, two days on for the store", EVENING, span("2026-12-21", "2026-12-25")],
    ["to a month from now", AFTERNOON, span("2026-12-23", "2027-01-23")],
    ["all in the future", AFTERNOON, span("2027-01-01", "2027-01-31")],
  ])("%s: FORBIDDEN before any figure is read; the owner still gets it", async (_, at, period) => {
    for (const vendorStatus of ["approved", "paused", "closed"]) {
      expect(await ask(at, period, actor({ role: "manager", vendorStatus })), vendorStatus).toEqual(
        { outcome: "FORBIDDEN", looked: false },
      );
    }
    expect(await ask(at, period, actor())).toEqual({ outcome: "read", looked: true });
  });

  it("every week Home can send, any hour, cut in the store's zone or, without one, the device's", async () => {
    const HOUR = 3_600_000;
    // Two weeks around the clocks going forward.
    const start = Date.parse("2026-03-02T00:00:00.000Z");
    for (const device of ["America/Toronto", "Pacific/Pago_Pago", "Pacific/Kiritimati"]) {
      const t = harness();
      t.advance(start - t.now());
      for (let hour = 0; hour < 14 * 24; hour += 1) {
        const period = homeWeek(device, t.now());
        // East of UTC, Monday's first hours make `from` a day after `to`: never a valid period.
        if (period.from <= period.to) {
          await expect(
            t.h.getVendorEarnings({ actor: manager, period }, meta()),
            `${device} ${new Date(t.now()).toISOString()}`,
          ).resolves.toMatchObject({ period });
        }
        t.advance(HOUR);
      }
    }
  });
});

describe("payout account (D-036, D-248): owner only, a 2FA in the last 10 minutes", () => {
  const press = (t: Harness, over: Record<string, unknown> = {}) => ({
    actor: actor(),
    twoFactorAt: new Date(t.now() - 60_000).toISOString(),
    idempotencyKey: key(),
    ...over,
  });
  const ask = (t: Harness, input: Record<string, unknown> = press(t)) =>
    t.h.createConnectOnboardingLink(input, meta()) as Promise<{
      url: string;
      expiresAt: string;
    }>;
  /** The warnings written, without what every line carries. */
  const warnings = (t: Harness) =>
    t.logs
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((l) => l["level"] === "warn")
      .map(({ message, failure, reason }) => ({ message, failure, reason }));
  const nothingMade = (t: Harness) => {
    expect(t.stripe.accounts).toHaveLength(0);
    expect(t.stripe.accountLinks).toHaveLength(0);
    expect(t.db.state.connect.size).toBe(0);
    expect(t.db.state.keyed.size).toBe(0);
    expect(t.db.state.events).toHaveLength(0);
  };
  /** No line carries the email, a link or an account id. */
  const nothingLogged = (t: Harness) => {
    expect(t.logs.join("\n")).not.toMatch(/@|https?:|stripe\.com|acct_/);
  };

  it("a manager, a stale or future 2FA, a rejected or closed store: refused before anyone is asked", async () => {
    const t = harness();
    for (const [over, code] of [
      [{ actor: actor({ role: "manager" }) }, "FORBIDDEN"],
      [{ actor: actor({ role: "staff" }) }, "FORBIDDEN"],
      [{ actor: actor({ vendorStatus: "rejected" }) }, "FORBIDDEN"],
      [{ actor: actor({ vendorStatus: "closed" }) }, "FORBIDDEN"],
      [{ twoFactorAt: new Date(t.now() - 11 * 60_000).toISOString() }, "TWO_FACTOR_REQUIRED"],
      [{ twoFactorAt: new Date(t.now() + 2 * 60_000).toISOString() }, "TWO_FACTOR_REQUIRED"],
    ] as const) {
      await expect(ask(t, press(t, over)), JSON.stringify(over)).rejects.toMatchObject({ code });
    }
    expect(t.emailsAsked).toEqual([]);
    nothingMade(t);
  });

  it("the first press: one recipient account with the owner's email, one row, payout_account.changed once, a link; the next only a new link", async () => {
    const t = harness();
    const first = await ask(t, press(t, { actor: actor({ vendorStatus: "under_review" }) }));
    const second = await ask(t);
    expect(t.stripe.accounts.map((a) => a.contactEmail)).toEqual([OWNER_EMAIL]);
    const account = t.stripe.accounts[0]?.id;
    expect([...t.db.state.connect]).toEqual([[VENDOR, account]]);
    expect(t.stripe.accountLinks).toEqual([
      { accountId: account, url: first.url },
      { accountId: account, url: second.url },
    ]);
    expect(second.url).not.toBe(first.url);
    // Asked of vendor-service only for the account that had to be made.
    expect(t.emailsAsked).toEqual([VENDOR]);
    expect(t.db.eventsOf("payout_account.changed")).toHaveLength(1);
    nothingLogged(t);
    // Kept nowhere: neither the link nor the email, in a stored answer or in an event.
    const kept = JSON.stringify([[...t.db.state.keyed], t.db.state.events]);
    expect(kept).not.toMatch(/@|https?:|stripe\.com/);
  });

  it("a repeat of the same press (its key) gets a new link, never the first again; another request under the key is refused", async () => {
    const t = harness();
    const input = press(t);
    const first = await ask(t, input);
    const again = await ask(t, input);
    expect(again.url).not.toBe(first.url);
    expect(t.stripe.accountLinks.map((l) => l.url)).toEqual([first.url, again.url]);
    await expect(ask(t, { ...input, actor: actor() })).rejects.toMatchObject({
      code: "IDEMPOTENCY_KEY_REUSED",
    });
    // A repeat is checked again as a press is: not once the 2FA is over 10 minutes old.
    t.advance(10 * 60_000);
    await expect(ask(t, input)).rejects.toMatchObject({ code: "TWO_FACTOR_REQUIRED" });
    expect(t.stripe.accountLinks).toHaveLength(2);
    expect(t.stripe.accounts).toHaveLength(1);
    expect(t.db.eventsOf("payout_account.changed")).toHaveLength(1);
  });

  it("an answer stored with a link in it (before D-248) is never given out: a new link instead", async () => {
    const t = harness();
    t.db.seed.connect(VENDOR, "acct_fakeVENDOR01");
    const input = press(t);
    const stored = "https://connect.stripe.com/setup/e/acct_fakeVENDOR01/stored";
    t.db.state.keyed.set(`createConnectOnboardingLink\u0000${input.idempotencyKey}`, {
      requestHash: await requestHash(input),
      response: { url: stored, expiresAt: new Date(t.now() + 60_000).toISOString() },
    });
    const { url } = await ask(t, input);
    expect(url).not.toBe(stored);
    expect(t.stripe.accountLinks).toEqual([{ accountId: "acct_fakeVENDOR01", url }]);
  });

  it("two first presses at once: one account, one row, one payout_account.changed, both links for that account", async () => {
    const t = harness();
    const links = await Promise.all([ask(t), ask(t)]);
    // Both met Stripe before either wrote the row (else this proves nothing).
    expect(t.stripe.calls.filter((c) => c === "createRecipientAccount")).toHaveLength(2);
    expect(t.stripe.accounts).toHaveLength(1);
    const account = t.stripe.accounts[0]?.id;
    expect([...t.db.state.connect]).toEqual([[VENDOR, account]]);
    expect(t.stripe.accountLinks.map((l) => l.accountId)).toEqual([account, account]);
    expect(new Set(links.map((l) => l.url)).size).toBe(2);
    expect(t.db.eventsOf("payout_account.changed")).toHaveLength(1);
  });

  it("another press wrote the store's row meanwhile: the link is for that account, never the one Stripe just answered", async () => {
    const t: Harness = harness({
      payoutEmail: () => {
        t.db.seed.connect(VENDOR, "acct_fakeFIRST001");
        return Promise.resolve(OWNER_EMAIL);
      },
    });
    await ask(t);
    expect(t.stripe.accounts.map((a) => a.id)).not.toContain("acct_fakeFIRST001");
    expect(t.stripe.accountLinks.map((l) => l.accountId)).toEqual(["acct_fakeFIRST001"]);
    expect([...t.db.state.connect]).toEqual([[VENDOR, "acct_fakeFIRST001"]]);
    expect(t.db.eventsOf("payout_account.changed")).toHaveLength(0);
  });

  it.each(["FORBIDDEN", "UNAVAILABLE"] as const)(
    "vendor-service's refusal (%s) is the answer, and nothing is made or kept",
    async (code) => {
      const t = harness({ payoutEmail: () => Promise.reject(refuse(code)) });
      await expect(ask(t)).rejects.toMatchObject({ code });
      nothingMade(t);
    },
  );

  it("a store whose account exists never needs its email again: vendor-service down, still a link", async () => {
    const t = harness({ payoutEmail: () => Promise.reject(refuse("UNAVAILABLE")) });
    t.db.seed.connect(VENDOR, "acct_fakeVENDOR01");
    await ask(t);
    expect(t.stripe.accountLinks.map((l) => l.accountId)).toEqual(["acct_fakeVENDOR01"]);
    expect(t.emailsAsked).toEqual([]);
  });

  it("Stripe refuses the account: its short code alone in the log, nothing kept, the next press works", async () => {
    const t = harness();
    t.stripe.failNext("createRecipientAccount", "invalid", "capability_not_available");
    await expect(ask(t)).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(warnings(t)).toEqual([
      {
        message: "connect_account_failed",
        failure: "invalid",
        reason: "capability_not_available",
      },
    ]);
    nothingMade(t);
    nothingLogged(t);
    await ask(t);
    expect(t.stripe.accounts).toHaveLength(1);
  });

  it("Stripe holds the store's key for another email (its answer was lost, then the owner changed address): an error line, since no press gets through for days", async () => {
    const t = harness();
    t.stripe.failNext("createRecipientAccount", "unavailable", "idempotency_error");
    await expect(ask(t)).rejects.toMatchObject({ code: "UNAVAILABLE" });
    const errors = t.logs
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((l) => l["level"] === "error");
    expect(errors.map(({ message, reason }) => ({ message, reason }))).toEqual([
      { message: "connect_account_key_taken", reason: "idempotency_error" },
    ]);
    nothingMade(t);
    nothingLogged(t);
  });

  it("switched off (PAYOUT_SETUP_ENABLED): UNAVAILABLE, nobody is asked and nothing is made; who may not ask is told so as before", async () => {
    const t = harness({ payoutSetup: false });
    await expect(ask(t)).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(t.emailsAsked).toEqual([]);
    nothingMade(t);
    await expect(ask(t, press(t, { actor: actor({ role: "manager" }) }))).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
  });

  it("the account's answer is lost (a timeout): nothing here; the next press finds the same account, never a second", async () => {
    const t = harness();
    t.stripe.loseNextAnswer("createRecipientAccount");
    const input = press(t);
    await expect(ask(t, input)).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(t.stripe.accounts).toHaveLength(1);
    expect(t.db.state.connect.size).toBe(0);
    expect(warnings(t)).toEqual([
      { message: "connect_account_failed", failure: "unavailable", reason: null },
    ]);
    // The same press again, then another.
    await ask(t, input);
    await ask(t);
    expect(t.stripe.accounts).toHaveLength(1);
    expect([...t.db.state.connect]).toEqual([[VENDOR, t.stripe.accounts[0]?.id]]);
    expect(t.db.eventsOf("payout_account.changed")).toHaveLength(1);
    nothingLogged(t);
  });

  it("Stripe refuses the link: its short code alone in the log; the account is kept and the same press again gets a link", async () => {
    const t = harness();
    t.stripe.failNext("createAccountLink", "invalid", "account_invalid");
    const input = press(t);
    await expect(ask(t, input)).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(warnings(t)).toEqual([
      { message: "connect_link_failed", failure: "invalid", reason: "account_invalid" },
    ]);
    nothingLogged(t);
    await ask(t, input);
    expect(t.stripe.accounts).toHaveLength(1);
    expect(t.stripe.accountLinks).toHaveLength(1);
    expect(t.db.eventsOf("payout_account.changed")).toHaveLength(1);
  });

  it("a failure that is not Stripe's answer (its body cut off by the time limit): UNAVAILABLE, and none of its text in the log", async () => {
    const t = harness();
    t.stripe.stripe.createAccountLink = ({ accountId }) =>
      Promise.reject(new Error(`cut off: https://connect.stripe.com/setup/e/${accountId}`));
    await expect(ask(t)).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(warnings(t)).toEqual([
      { message: "connect_link_failed", failure: "error", reason: null },
    ]);
    nothingLogged(t);
  });

  describe("answers inside the caller's 10 seconds", () => {
    /** A first press where vendor-service, then Stripe's account call, each take this long. */
    const slow = (emailMs: number, accountMs: number) => {
      const t: Harness = harness({
        payoutEmail: () => {
          t.advance(emailMs);
          return Promise.resolve(OWNER_EMAIL);
        },
      });
      const { stripe } = t.stripe;
      const answer = stripe.createRecipientAccount.bind(stripe);
      stripe.createRecipientAccount = async (input) => {
        const made = await answer(input);
        t.advance(accountMs);
        return made;
      };
      return t;
    };

    it("6 seconds to make the account, which Stripe is slow at; 4 for the link", async () => {
      const t = slow(0, 0);
      await ask(t);
      expect(t.stripe.onboardingTimeouts).toEqual([
        { method: "createRecipientAccount", timeoutMs: 6_000 },
        { method: "createAccountLink", timeoutMs: 4_000 },
      ]);
    });

    it("an account made in 5 seconds is a first press answered: the link has what is left of 8, two kept for our own database", async () => {
      const t = slow(0, 5_000);
      await ask(t);
      expect(t.stripe.onboardingTimeouts.map((c) => c.timeoutMs)).toEqual([6_000, 3_000]);
      expect(t.stripe.accountLinks).toHaveLength(1);
    });

    it("everything as slow as it may be: the email's 1.5 seconds and the account's 6 leave the link half a second", async () => {
      const t = slow(1_500, 6_000);
      await ask(t);
      expect(t.stripe.onboardingTimeouts.map((c) => c.timeoutMs)).toEqual([6_000, 500]);
    });

    it("the account never has more than what is left of 8 seconds either", async () => {
      const t = slow(3_000, 0);
      await ask(t);
      expect(t.stripe.onboardingTimeouts.map((c) => c.timeoutMs)).toEqual([5_000, 4_000]);
    });

    it("no time left for the link: UNAVAILABLE, the account's row kept; the next press goes straight to the link", async () => {
      const t = slow(0, 8_000);
      await expect(ask(t)).rejects.toMatchObject({ code: "UNAVAILABLE" });
      expect(t.stripe.accountLinks).toHaveLength(0);
      expect(warnings(t)).toEqual([{ message: "connect_onboarding_out_of_time" }]);
      expect([...t.db.state.connect]).toEqual([[VENDOR, t.stripe.accounts[0]?.id]]);
      const before = t.stripe.onboardingTimeouts.length;
      await ask(t);
      // Stripe is asked for the link alone, with the whole of its time.
      expect(t.stripe.onboardingTimeouts.slice(before)).toEqual([
        { method: "createAccountLink", timeoutMs: 4_000 },
      ]);
      expect(t.stripe.accounts).toHaveLength(1);
      expect(t.stripe.accountLinks).toHaveLength(1);
      expect(t.db.eventsOf("payout_account.changed")).toHaveLength(1);
    });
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

  it("no_courier (D-241): paid as after an over-cap cancel, and once whichever reason comes first", async () => {
    const reasons = ["no_courier", "over_cap_cancel"] as const;
    for (const [first, second] of [reasons, [...reasons].reverse()] as const) {
      const t = harness();
      withCard(t);
      const { refId } = await placeHold(t);
      const input = { refType: "order" as const, refId, vendorId: VENDOR };
      await expect(
        t.h.compensateVendor(
          { ...input, reasonKind: first, amountCents: 5183, idempotencyKey: key() },
          meta(),
        ),
      ).rejects.toMatchObject({ code: "REFUND_EXCEEDS_PAID" });
      const paid = { ...input, reasonKind: first, amountCents: 3800, idempotencyKey: key() };
      const answer = await t.h.compensateVendor(paid, meta());
      expect(answer).toMatchObject({ amountCents: 3800 });
      // Asked again under its own key: the same answer, nothing more.
      expect(await t.h.compensateVendor(paid, meta())).toEqual(answer);
      for (const reasonKind of [first, second]) {
        await expect(
          t.h.compensateVendor({ ...paid, reasonKind, idempotencyKey: key() }, meta()),
        ).rejects.toMatchObject({ code: "CONFLICT" });
      }
      expect(t.db.balanceOf("refund_expense")).toBe(3800);
      expect(t.db.balanceOf(`vendor_payable:${VENDOR}`)).toBe(-3800);
    }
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

  it("one person whose points cannot expire never stops the others: staff see it, and the next day takes them again (D-243, item 31 (c))", async () => {
    const t = harness();
    const people = [USER, uuidv7(), uuidv7()];
    for (const userId of people) {
      t.db.seed.points({
        id: uuidv7(),
        userId,
        kind: "earn",
        points: 2,
        entryKey: `seed:${userId}`,
        availableAt: new Date(NOW),
        createdAt: new Date(NOW),
      });
      await t.db.store.tx(
        SYSTEM,
        (tx) =>
          tx.saveProgress({
            userId,
            carryCents: 0,
            completedOrders: 1,
            lastCompletedAt: new Date(NOW),
          }),
        "write",
      );
    }
    t.advance(370 * DAY);
    const left = async () =>
      Promise.all(people.map(async (id) => (await t.h.pointsOf(id)).available));
    // The first of them fails every time (a row the database refuses).
    const original = t.db.store.tx.bind(t.db.store);
    t.db.store.tx = (actor, work, access) =>
      original(
        actor,
        (tx) =>
          work({
            ...tx,
            insertPoints: (entry) =>
              entry.userId === USER
                ? Promise.reject(Object.assign(new Error("refused"), { code: "23514" }))
                : tx.insertPoints(entry),
          }),
        access,
      );
    // The run fails as a whole, so Cloudflare shows it, after everyone was tried.
    await expect(t.h.runDaily(uuidv7())).rejects.toThrow("daily job failed: points_expiry");
    expect(await left()).toEqual([2, 0, 0]);
    const lines = t.logs.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines.filter((l) => l["level"] === "error")).toEqual([
      expect.objectContaining({
        message: "points_expiry_failed",
        errorType: "Error",
        sqlState: "23514",
      }) as unknown,
      expect.objectContaining({
        message: "daily_job_failed",
        step: "points_expiry",
        failed: 1,
      }) as unknown,
    ]);
    expect(lines.find((l) => l["message"] === "daily")).toMatchObject({ users: 3, expired: 4 });
    // No line names the person.
    expect(t.logs.join("\n")).not.toContain(USER);

    t.db.store.tx = original;
    t.advance(DAY);
    expect(await t.h.runDaily(uuidv7())).toEqual({ users: 1, expired: 2 });
    expect(await left()).toEqual([0, 0, 0]);
    expect(t.db.state.points.filter((p) => p.kind === "expire")).toHaveLength(3);
  });
});
