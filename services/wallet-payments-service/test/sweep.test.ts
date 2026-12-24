import { describe, expect, it } from "vitest";

import { DAY_MS, stableId, SYSTEM } from "../src/deps";
import { uuidv7 } from "../src/lib/ids";
import type { HoldRow, LinkRow } from "../src/store";
import type { LinkIntent } from "../src/stripe";
import { handleStripeWebhook } from "../src/webhook";
import { FAKE_CONNECT_WEBHOOK_SECRET, FAKE_WEBHOOK_SECRET } from "./fake-keys";
import { harness, USER } from "./helpers";
import type { Harness } from "./helpers";
import { sign } from "./sign";

/**
 * The every-minute sweep of open links on our pay page past their expiry (D-152). It used to read
 * only the 50 oldest, and to leave one already authorised or paid at Stripe to its webhook: 50
 * whose webhook never came (events missing on an endpoint) stopped it for good. Now it settles
 * those itself from Stripe's own answer (held as their webhook would, or sent back if late), and
 * each run starts at another point of the links, so a link it cannot settle yet never holds back
 * the ones after it. Stripe's side of the reconciling runs for real in
 * test/integration/stripe.test.ts; here the fake Stripe answers the link PaymentIntents a test
 * puts there, for what the real run cannot reach cheaply (60 links, a link closed meanwhile).
 */

const AMOUNT = 2000;
const MIN = 60_000;

type Kind = LinkRow["holdKind"];

/** An open link past its expiry, and its PaymentIntent at Stripe in the state given. */
async function expiredLink(
  t: Harness,
  options: {
    status: string;
    kind?: Kind;
    /** When the bank authorised (ms); default 5 minutes before the link expired. */
    authorisedAt?: number;
    /** Stripe's amount, when it is not the link's. */
    stripeAmount?: number;
    id?: string;
    expiresAt?: number;
  },
) {
  const kind = options.kind ?? "link_auth";
  const expiresAt = options.expiresAt ?? t.now() - MIN;
  const row: LinkRow = {
    id: options.id ?? uuidv7(),
    holdId: uuidv7(),
    userId: USER,
    refType: kind === "link" ? "booking" : "order",
    refId: uuidv7(),
    part: "order",
    amountCents: AMOUNT,
    paymentIntentId: `pi_fake${uuidv7().replaceAll("-", "")}`,
    holdKind: kind,
    failedAttempts: 0,
    summaryHash: "b".repeat(64),
    status: "open",
    expiresAt: new Date(expiresAt),
    createdAt: new Date(expiresAt - 30 * MIN),
  };
  await t.db.store.tx(SYSTEM, async (tx) => tx.insertLink(row), "write");
  const amount = options.stripeAmount ?? AMOUNT;
  const paid = options.status === "requires_capture" || options.status === "succeeded";
  const intent: LinkIntent = {
    id: row.paymentIntentId ?? "",
    status: options.status,
    amountCents: amount,
    amountCapturableCents: options.status === "requires_capture" ? amount : 0,
    amountReceivedCents: options.status === "succeeded" ? amount : 0,
    amountRefundedCents: 0,
    currency: "cad",
    captureMethod: kind === "link_auth" ? "manual" : "automatic",
    purpose: "order_link",
    holdId: row.holdId,
    clientSecret: `${row.paymentIntentId ?? ""}_secret_fake`,
    authorisedAt: paid ? (options.authorisedAt ?? expiresAt - 5 * MIN) : undefined,
  };
  t.stripe.putLinkIntent(intent);
  return { row, intent };
}

const linkStatus = (t: Harness, id: string) => t.db.state.links.find((l) => l.id === id)?.status;
const stripeStatus = (t: Harness, pi: string) => t.stripe.linkIntents.get(pi)?.status;
const holdsOf = (t: Harness, refId: string) => t.db.state.holds.filter((h) => h.refId === refId);
const eventsFor = (t: Harness, type: string, refId: string) =>
  t.db.eventsOf(type).filter((e) => (e.data as { refId?: string }).refId === refId);

const SECRETS = { platform: FAKE_WEBHOOK_SECRET, connect: FAKE_CONNECT_WEBHOOK_SECRET };
let evtN = 0;
async function deliver(t: Harness, type: string, object: Record<string, unknown>) {
  const body = JSON.stringify({
    id: `evt_fakeSWEEP${String(++evtN).padStart(6, "0")}`,
    type,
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

describe("the link sweep settles a link whose payment's webhook never came", () => {
  it("an authorisation made in time becomes the order's link_auth hold once (payment.succeeded, hold.created); its webhook landing later changes nothing", async () => {
    const t = harness();
    const { row, intent } = await expiredLink(t, { status: "requires_capture" });
    expect(await t.h.sweepLinks(uuidv7())).toBe(1);
    expect(linkStatus(t, row.id)).toBe("paid");
    const holds = holdsOf(t, row.refId);
    expect(holds).toHaveLength(1);
    expect(holds[0]).toMatchObject({
      id: row.holdId,
      kind: "link_auth",
      status: "held",
      heldCents: AMOUNT,
      amountCents: AMOUNT,
      stripePaymentIntentId: intent.id,
    });
    // The authorisation lapses about 7 days after the bank made it, not after the sweep.
    expect(holds[0]?.captureBefore?.getTime()).toBe((intent.authorisedAt ?? 0) + 7 * DAY_MS);
    expect(eventsFor(t, "payment.succeeded", row.refId)).toHaveLength(1);
    expect(eventsFor(t, "hold.created", row.refId)).toHaveLength(1);
    // Nothing posts for an authorisation (D-152): the money stays on the customer's card.
    expect(t.db.state.posts.filter((p) => p.refId === row.refId)).toEqual([]);
    expect(stripeStatus(t, intent.id)).toBe("requires_capture");
    // Ops hears that an endpoint lost the event (the order was confirmed by the sweep, late).
    expect(t.logs.some((l) => l.includes("link settled by the sweep"))).toBe(true);

    // The webhook lands after all: the same hold, nothing twice.
    expect(
      await deliver(t, "payment_intent.amount_capturable_updated", {
        id: intent.id,
        metadata: { purpose: "order_link" },
      }),
    ).toEqual({ status: 200, outcome: "ignored" });
    expect(holdsOf(t, row.refId)).toHaveLength(1);
    expect(eventsFor(t, "payment.succeeded", row.refId)).toHaveLength(1);
    // And the next run has nothing left to do.
    t.advance(MIN);
    expect(await t.h.sweepLinks(uuidv7())).toBe(0);
  });

  it("a booking charged at once whose payment's webhook never came is held in user_hold, as its webhook would", async () => {
    const t = harness();
    const { row, intent } = await expiredLink(t, { status: "succeeded", kind: "link" });
    expect(await t.h.sweepLinks(uuidv7())).toBe(1);
    expect(linkStatus(t, row.id)).toBe("paid");
    expect(holdsOf(t, row.refId)).toEqual([
      expect.objectContaining({ id: row.holdId, kind: "link", stripePaymentIntentId: intent.id }),
    ]);
    expect(t.db.balanceOf(`user_hold:${row.holdId}`)).toBe(-AMOUNT);
    expect(eventsFor(t, "payment.succeeded", row.refId)).toHaveLength(1);
    expect(t.stripe.refunds).toEqual([]);
  });

  it("an authorisation made after the link expired is voided; a payment made after it, or of another amount, goes back to the card; nothing is held or announced", async () => {
    const t = harness();
    const late = await expiredLink(t, {
      status: "requires_capture",
      authorisedAt: t.now(), // after the link's expiry (a minute ago)
    });
    const latePaid = await expiredLink(t, {
      status: "succeeded",
      kind: "link",
      authorisedAt: t.now(),
    });
    const wrong = await expiredLink(t, { status: "requires_capture", stripeAmount: AMOUNT - 1 });
    expect(await t.h.sweepLinks(uuidv7())).toBe(3);
    for (const { row } of [late, latePaid, wrong]) {
      expect(linkStatus(t, row.id)).toBe("expired");
      expect(holdsOf(t, row.refId)).toEqual([]);
      expect(eventsFor(t, "payment.succeeded", row.refId)).toEqual([]);
    }
    expect(stripeStatus(t, late.intent.id)).toBe("canceled");
    expect(stripeStatus(t, wrong.intent.id)).toBe("canceled");
    expect(t.stripe.refunds).toEqual([
      expect.objectContaining({ pi: latePaid.intent.id, amount: AMOUNT }),
    ]);
    expect(t.logs.some((l) => l.includes("payment sent back"))).toBe(true);
    // Its webhook landing later sends nothing back twice.
    expect(
      await deliver(t, "payment_intent.succeeded", {
        id: latePaid.intent.id,
        metadata: { purpose: "order_link" },
      }),
    ).toMatchObject({ status: 200 });
    expect(t.stripe.refunds).toHaveLength(1);
  });

  it("a link closed meanwhile (a freeze, a new amount) between the sweep's read and its hold: the authorisation is voided at once, never held", async () => {
    const t = harness();
    const { row, intent } = await expiredLink(t, { status: "requires_capture" });
    // The freeze commits its close just before the sweep's write transaction.
    const original = t.db.store.tx.bind(t.db.store);
    let closed = false;
    t.db.store.tx = (actor, work, access) => {
      if (access === "write" && !closed) {
        closed = true;
        const link = t.db.state.links.find((l) => l.id === row.id);
        if (link !== undefined) link.status = "expired";
      }
      return original(actor, work, access);
    };
    expect(await t.h.sweepLinks(uuidv7())).toBe(1);
    expect(closed).toBe(true);
    expect(holdsOf(t, row.refId)).toEqual([]);
    expect(eventsFor(t, "payment.succeeded", row.refId)).toEqual([]);
    expect(stripeStatus(t, intent.id)).toBe("canceled");
  });

  it("a PaymentIntent still being processed, or captured outside the wallet, is left as it is and logged", async () => {
    const t = harness();
    const processing = await expiredLink(t, { status: "processing" });
    const captured = await expiredLink(t, { status: "succeeded", kind: "link_auth" });
    expect(await t.h.sweepLinks(uuidv7())).toBe(0);
    for (const { row, intent } of [processing, captured]) {
      expect(linkStatus(t, row.id)).toBe("open");
      expect(holdsOf(t, row.refId)).toEqual([]);
      expect(t.stripe.linkIntents.get(intent.id)?.status).toBe(intent.status);
    }
    expect(t.logs.filter((l) => l.includes("link sweep waits")).length).toBe(2);
  });
});

describe("links the sweep cannot settle never hold back the ones after them", () => {
  it("60 older links stuck at Stripe and one newer awaiting a card whose id sorts after them all: every one is read within a few runs of at most 50, and the newer one is closed and cancelled", async () => {
    const t = harness();
    const stuck = [];
    for (let i = 0; i < 60; i++) {
      // Ids made from a seed, so the runs are the same every time (ids are hashes, as the
      // wallet's own link rows are).
      stuck.push(
        await expiredLink(t, {
          status: "processing",
          id: await stableId(`sweep-test:stuck:${String(i)}`),
          // Still in their first hour through every run below, so each run may read any of them.
          expiresAt: t.now() - 45 * MIN + i * 1000,
        }),
      );
    }
    // Its id sorts last: a sweep that always started at the lowest id would never reach it.
    const waiting = await expiredLink(t, {
      status: "requires_payment_method",
      id: "ffffffff-ffff-7fff-bfff-ffffffffffff",
    });
    const read = new Set<string>();
    let runs = 0;
    while (linkStatus(t, waiting.row.id) === "open" || read.size < 61) {
      if (runs === 10) break;
      const before = t.stripe.linkReads.length;
      await t.h.sweepLinks(uuidv7());
      const thisRun = t.stripe.linkReads.slice(before);
      expect(thisRun.length).toBeLessThanOrEqual(50);
      for (const pi of thisRun) read.add(pi);
      runs += 1;
      t.advance(MIN);
    }
    expect(linkStatus(t, waiting.row.id)).toBe("expired");
    expect(stripeStatus(t, waiting.intent.id)).toBe("canceled");
    expect(read.size).toBe(61);
    for (const { row } of stuck) expect(linkStatus(t, row.id)).toBe("open");
  });
});

describe("a link not settled an hour past its expiry is read every 15 minutes (D-243, item 31 (b))", () => {
  /** One run a minute, at the cron's scheduled time; how many times Stripe was asked in each. */
  async function runs(t: Harness, minutes: number, onMinute?: (minute: number) => void) {
    const reads: number[] = [];
    for (let i = 0; i < minutes; i++) {
      t.advance(MIN);
      onMinute?.(i + 1);
      const before = t.stripe.linkReads.length;
      await t.h.sweepLinks(uuidv7(), t.now());
      reads.push(t.stripe.linkReads.length - before);
    }
    return reads;
  }
  const lines = (t: Harness, message: string) =>
    t.logs
      .map((l) => JSON.parse(l) as { level: string; message: string })
      .filter((l) => l.message === message)
      .map((l) => l.level);

  it("read every minute for an hour, then every 15 minutes for as long as it is unsettled: 152 times in its first day, not 1,440; staff hear at each", async () => {
    const t = harness();
    // Its expiry 20 seconds into a minute: the spacing counts whole minutes of the cron's.
    await expiredLink(t, { status: "processing", expiresAt: t.now() + 20_000 });
    const reads = await runs(t, 1440);
    expect(reads.slice(0, 60)).toEqual(Array.from({ length: 60 }, () => 1));
    const later = reads.flatMap((n, i) => (n === 0 || i < 60 ? [] : [i + 1]));
    expect(later.slice(0, 4)).toEqual([61, 76, 91, 106]);
    expect(new Set(later.slice(1).map((m, i) => m - (later[i] ?? 0)))).toEqual(new Set([15]));
    expect(t.stripe.linkReads).toHaveLength(152);
    expect(lines(t, "link sweep waits")).toEqual(Array.from({ length: 152 }, () => "error"));
  });

  it("a failing one is told at error in the first minute past the hour, as before, then at each read", async () => {
    const t = harness();
    await expiredLink(t, { status: "processing", expiresAt: t.now() + 20_000 });
    const levels: string[][] = [];
    await runs(t, 91, () => {
      t.stripe.failNext("readLinkIntent", "invalid", "resource_missing");
    });
    levels.push(lines(t, "link sweep skipped one"));
    expect(levels[0]).toEqual([
      ...Array.from({ length: 60 }, () => "warn"),
      "error",
      "error",
      "error",
    ]);
  });

  it("it still settles: an authorisation Stripe shows hours later is held within 15 minutes, once", async () => {
    const t = harness();
    const { row, intent } = await expiredLink(t, { status: "processing" });
    await runs(t, 5 * 60 + 7);
    expect(holdsOf(t, row.refId)).toEqual([]);
    t.stripe.putLinkIntent({
      ...intent,
      status: "requires_capture",
      amountCapturableCents: AMOUNT,
      authorisedAt: +row.expiresAt - MIN,
    });
    await runs(t, 15);
    expect(linkStatus(t, row.id)).toBe("paid");
    expect(holdsOf(t, row.refId)).toEqual([
      expect.objectContaining({ id: row.holdId, kind: "link_auth", status: "held" }),
    ]);
    expect(eventsFor(t, "payment.succeeded", row.refId)).toHaveLength(1);
  });

  it("one that must go back, Stripe refusing for six days: released before the card authorisation lapses", async () => {
    const t = harness();
    const authorisedAt = t.now();
    const { row, intent } = await expiredLink(t, {
      status: "requires_capture",
      authorisedAt, // after the link's expiry: it cannot be held
    });
    const lapses = authorisedAt + 7 * DAY_MS;
    t.advance(6 * DAY_MS + 23 * 60 * MIN);
    await runs(t, 40, () => {
      t.stripe.failNext("cancelPaymentIntent", "invalid");
    });
    expect(linkStatus(t, row.id)).toBe("open");
    expect(lines(t, "link sweep skipped one")).toContain("error");
    // Stripe answers again 20 minutes before the lapse.
    t.stripe.clearFailures();
    await runs(t, 15);
    expect(t.now()).toBeLessThan(lapses);
    expect(stripeStatus(t, intent.id)).toBe("canceled");
    expect(linkStatus(t, row.id)).toBe("expired");
    expect(holdsOf(t, row.refId)).toEqual([]);
  });

  it("links waiting for their minute take no place in the 50 a run reads, and are each read when it comes", async () => {
    const t = harness();
    // 120 links hours old, their minutes spread over the 15; their ids sort before the new one's.
    for (let i = 0; i < 120; i++) {
      await expiredLink(t, {
        status: "processing",
        id: await stableId(`sweep-test:old:${String(i)}`),
        expiresAt: t.now() - 3 * 60 * MIN - i * MIN,
      });
    }
    const fresh = await expiredLink(t, {
      status: "requires_payment_method",
      id: "ffffffff-ffff-7fff-bfff-ffffffffffff",
    });
    const reads = await runs(t, 15);
    expect(linkStatus(t, fresh.row.id)).toBe("expired");
    // The new one in the first run; the 120 old ones once each, 8 a run.
    expect(reads).toEqual([9, ...Array.from({ length: 14 }, () => 8)]);
    expect(new Set(t.stripe.linkReads).size).toBe(121);
  });

  it("the minute is the cron's own, so a run a few seconds early or late neither skips a link nor reads it twice", async () => {
    const t = harness();
    await expiredLink(t, { status: "processing", expiresAt: t.now() - 180 * MIN });
    const start = t.now();
    let clock = start;
    for (let i = 1; i <= 30; i++) {
      const at = start + i * MIN;
      // The run itself starts 10, 20 or 65 seconds after its scheduled minute.
      const real = at + ([10, 65, 20][i % 3] ?? 0) * 1000;
      t.advance(real - clock);
      clock = real;
      await t.h.sweepLinks(uuidv7(), at);
    }
    expect(t.stripe.linkReads).toHaveLength(2);
  });
});

describe("a payment already sent back is never sent back again, nor held (review M2, L1)", () => {
  it("a late event for a payment the sweep refunded, after Stripe forgot the key (24 hours): nothing refunded again, answered 200 (Stripe keeps a refunded PaymentIntent `succeeded`)", async () => {
    const t = harness();
    const { row, intent } = await expiredLink(t, {
      status: "succeeded",
      kind: "link",
      authorisedAt: t.now(),
    });
    expect(await t.h.sweepLinks(uuidv7())).toBe(1);
    expect(t.stripe.refunds).toHaveLength(1);
    t.advance(25 * 60 * MIN);
    t.stripe.forgetKeys();
    expect(
      await deliver(t, "payment_intent.succeeded", {
        id: intent.id,
        metadata: { purpose: "order_link" },
      }),
    ).toEqual({ status: 200, outcome: "sent_back" });
    expect(t.stripe.refunds).toHaveLength(1);
    expect(linkStatus(t, row.id)).toBe("expired");
  });

  it("Stripe answering a send-back's refund with charge_already_refunded (a refund landed after our read) counts as sent back, for the sweep and the webhook", async () => {
    const t = harness();
    const swept = await expiredLink(t, {
      status: "succeeded",
      kind: "link",
      authorisedAt: t.now(),
    });
    t.stripe.failNext("createRefund", "invalid", "charge_already_refunded");
    expect(await t.h.sweepLinks(uuidv7())).toBe(1);
    expect(linkStatus(t, swept.row.id)).toBe("expired");
    expect(holdsOf(t, swept.row.refId)).toEqual([]);
    const late = await expiredLink(t, {
      status: "succeeded",
      kind: "link",
      authorisedAt: t.now(),
    });
    t.stripe.failNext("createRefund", "invalid", "charge_already_refunded");
    expect(
      await deliver(t, "payment_intent.succeeded", {
        id: late.intent.id,
        metadata: { purpose: "order_link" },
      }),
    ).toEqual({ status: 200, outcome: "sent_back" });
    expect(linkStatus(t, late.row.id)).toBe("expired");
    expect(t.stripe.refunds).toEqual([]);
  });

  it("a payment refunded whose link then failed to close, and the part's other hold released since: the next run never holds the refunded money", async () => {
    const t = harness();
    const { row } = await expiredLink(t, { status: "succeeded", kind: "link" });
    // The part is already paid another way, so this payment goes back.
    const other: HoldRow = {
      id: uuidv7(),
      userId: USER,
      refType: row.refType,
      refId: row.refId,
      part: "order",
      kind: "link",
      heldCents: AMOUNT,
      amountCents: AMOUNT,
      pointsUsed: 0,
      stripePaymentIntentId: "pi_fakeOTHERPAY01",
      status: "held",
      capturedCents: 0,
      refundedCents: 0,
      pointsReturned: 0,
      pointsEarned: 0,
      pointsClawedBack: 0,
      itemsSubtotalCents: 0,
      vendorTaxCents: 0,
      commissionCents: 0,
      createdAt: new Date(t.now()),
    };
    await t.db.store.tx(SYSTEM, (tx) => tx.insertHold(other), "write");
    // The refund lands at Stripe; the link's close after it fails (the database lost).
    const original = t.db.store.tx.bind(t.db.store);
    let failed = false;
    t.db.store.tx = (actor, work, access) => {
      if (access === "write" && !failed) {
        failed = true;
        return Promise.reject(new Error("database down"));
      }
      return original(actor, work, access);
    };
    expect(await t.h.sweepLinks(uuidv7())).toBe(0);
    t.db.store.tx = original;
    expect(failed).toBe(true);
    expect(t.stripe.refunds).toHaveLength(1);
    expect(linkStatus(t, row.id)).toBe("open");
    // The other hold is released (its order cancelled): nothing in the database says this money
    // went back, only Stripe's charge does.
    await t.db.store.tx(SYSTEM, (tx) => tx.saveHold({ ...other, status: "released" }), "write");
    t.advance(MIN);
    expect(await t.h.sweepLinks(uuidv7())).toBe(1);
    expect(holdsOf(t, row.refId).map((h) => h.id)).toEqual([other.id]);
    expect(eventsFor(t, "payment.succeeded", row.refId)).toEqual([]);
    expect(t.stripe.refunds).toHaveLength(1);
    expect(linkStatus(t, row.id)).toBe("expired");
  });
});

describe("the sweep's failures (review L3, L5)", () => {
  it("an idempotency key in use by another request (Stripe's 409) skips that link this run and the run goes on; Stripe down still stops it", async () => {
    const t = harness();
    const a = await expiredLink(t, { status: "requires_payment_method" });
    const b = await expiredLink(t, { status: "requires_payment_method" });
    t.stripe.failNext("cancelPaymentIntent", "unavailable", "idempotency_key_in_use");
    expect(await t.h.sweepLinks(uuidv7())).toBe(1);
    expect([linkStatus(t, a.row.id), linkStatus(t, b.row.id)]).toEqual(["expired", "expired"]);
    expect([a, b].filter((l) => stripeStatus(t, l.intent.id) === "canceled")).toHaveLength(1);

    const down = harness();
    const c = await expiredLink(down, { status: "requires_payment_method" });
    const d = await expiredLink(down, { status: "requires_payment_method" });
    down.stripe.failNext("cancelPaymentIntent", "unavailable");
    expect(await down.h.sweepLinks(uuidv7())).toBe(0);
    // The first was closed here before its cancel; the run stopped before the second.
    expect([linkStatus(down, c.row.id), linkStatus(down, d.row.id)].sort()).toEqual([
      "expired",
      "open",
    ]);
  });

  it("a link it keeps failing to settle is logged at error once it is more than an hour past its expiry, at warn before", async () => {
    const t = harness();
    await expiredLink(t, {
      status: "succeeded",
      kind: "link",
      expiresAt: t.now() - 10 * MIN,
      authorisedAt: t.now(),
    });
    await expiredLink(t, {
      status: "succeeded",
      kind: "link",
      expiresAt: t.now() - 61 * MIN,
      authorisedAt: t.now(),
    });
    // Both paid late, so both go back, and Stripe refuses both refunds (a disputed charge, say).
    t.stripe.failNext("createRefund", "invalid", "charge_disputed");
    t.stripe.failNext("createRefund", "invalid", "charge_disputed");
    expect(await t.h.sweepLinks(uuidv7())).toBe(0);
    const skipped = t.logs
      .map((l) => JSON.parse(l) as { level: string; message: string })
      .filter((l) => l.message === "link sweep skipped one")
      .map((l) => l.level)
      .sort();
    expect(skipped).toEqual(["error", "warn"]);
  });
});
