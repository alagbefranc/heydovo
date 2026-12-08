import { describe, expect, it } from "vitest";

import { DAY_MS, stableId, SYSTEM } from "../src/deps";
import { uuidv7 } from "../src/lib/ids";
import type { LinkRow } from "../src/store";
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
  it("60 older links stuck at Stripe and one newer awaiting a card: every one is read within a few runs of at most 50, and the newer one is closed and cancelled", async () => {
    const t = harness();
    const stuck = [];
    for (let i = 0; i < 60; i++) {
      // Ids made from a seed, so the runs are the same every time (ids are hashes, as the
      // wallet's own link rows are).
      stuck.push(
        await expiredLink(t, {
          status: "processing",
          id: await stableId(`sweep-test:stuck:${String(i)}`),
          expiresAt: t.now() - 60 * MIN + i * 1000,
        }),
      );
    }
    const waiting = await expiredLink(t, {
      status: "requires_payment_method",
      id: await stableId("sweep-test:waiting"),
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
