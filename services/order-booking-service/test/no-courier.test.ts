import { deliveryServiceEvents, walletPaymentsEvents } from "@heydovo/contracts";
import { fakeError } from "@heydovo/sdk/testing";
import { describe, expect, it } from "vitest";
import wrangler from "../wrangler.jsonc?raw";

import { Config } from "../src/config";
import { bookCourier, courierTries } from "../src/courier";
import { checkEnv } from "../src/lib/env";
import { uuidv7 } from "../src/lib/ids";
import { noCourierTimeout } from "../src/no-courier";
import {
  bookingDraft,
  confirmedWith,
  keepingAnswers,
  key,
  meta,
  MINUTE,
  must,
  OTHER_USER,
  pinVerified,
  preparing,
  ready,
  refusal,
  setup,
  staff,
  USER,
} from "./helpers";
import type { DraftOut, T } from "./helpers";

/**
 * No courier to be had for a ready order (D-241, D-264): the offer, its answers, no answer, staff's
 * cancel, and an opt-out during an open choice (D-112). The order's total is 3197: items 1997 and
 * their tax 24, delivery 800 + 96, service 250 + 30. The store's pay is the items less 5%.
 */

const SWEEP = "00000000-0000-7000-8000-000000000099";
const HOUR = 60 * MINUTE;
const DELIVERY = 800 + 96;
const TOTAL = 3197;
const STORE_PAY = 1997 - 100;

async function sweeps(t: T, minutes: number) {
  for (let i = 0; i < minutes; i++) {
    t.advance(MINUTE);
    await t.h.runDue(SWEEP);
  }
}

/** Sweeps, minute by minute, until it is so; three hours at most. */
async function sweepsUntil(t: T, so: () => boolean) {
  for (let i = 0; i < 180 && !so(); i++) await sweeps(t, 1);
  expect(so()).toBe(true);
}

const releases = (t: T) => t.calls(t.fakes.wallet, "release");
const refunds = (t: T) => t.calls(t.fakes.wallet, "refund");
const paid = (t: T) => t.calls(t.fakes.wallet, "compensateVendor");
const books = (t: T) => t.calls(t.fakes.delivery, "book");
const cancels = (t: T) => t.calls(t.fakes.delivery, "cancel");
const offers = (t: T) => t.events("delivery.no_courier");
const cancelled = (t: T) => t.events("order.cancelled").map((e) => e.data);
const statusEvents = (t: T, id: string) =>
  t.memory.state.statusEvents.filter((e) => e.refId === id);

const choose = (t: T, orderId: string, choice: "pickup" | "cancel", idempotencyKey = key()) =>
  t.h.chooseOverCapOption({ orderId, userId: USER, choice, idempotencyKey }, meta()) as Promise<{
    ref: string;
    status: string;
    refundCents: number;
  }>;

describe("the over-cap choice sends what it sent before D-264", () => {
  const overCapped = async (t: T, fee = 1500) => {
    t.control.quotes = [800, fee, fee];
    return ready(t);
  };

  it("pickup: the same step, event and answer, field for field", async () => {
    const t = setup();
    t.deps.noCourierOffer = true;
    const d = await overCapped(t);
    const id = d.draftId;
    expect(await choose(t, id, "pickup")).toEqual({
      ref: d.ref,
      status: "READY_FOR_PICKUP",
      refundCents: DELIVERY,
    });
    const holdId = must(t.order(id).holdId);
    expect(releases(t)).toEqual([
      { holdId, amountCents: DELIVERY, idempotencyKey: `${id}:overcap-pickup` },
    ]);
    expect(t.order(id).settlements).toEqual([
      {
        key: `${id}:overcap-pickup`,
        kind: "release",
        holdId,
        amountCents: DELIVERY,
        done: true,
      },
    ]);
    const said = must(t.events("order.ready").at(-1));
    expect(said).toMatchObject({
      idempotencyKey: `${id}:ready:pickup`,
      actor: { kind: "user", id: USER },
      data: { fulfilment: "pickup", readyAt: new Date(t.now()).toISOString() },
    });
    expect(statusEvents(t, id).at(-1)).toMatchObject({
      to: "READY_FOR_PICKUP",
      actorKind: "user",
      reason: "over_cap_pickup",
    });
  });

  it("cancel, and no reply above $15: the same steps, the store's pay with over_cap_cancel", async () => {
    for (const by of ["user", "system"] as const) {
      const t = setup();
      t.deps.noCourierOffer = true;
      const d = await overCapped(t, 2400);
      const id = d.draftId;
      if (by === "user") {
        expect(await choose(t, id, "cancel")).toEqual({
          ref: d.ref,
          status: "CANCELLED",
          refundCents: TOTAL,
        });
      } else await sweeps(t, 12);
      const { holdId, vendorId } = t.order(id);
      expect(t.order(id).settlements).toEqual([
        { key: `${id}:overcap-cancel`, kind: "release", holdId, amountCents: TOTAL, done: true },
        { key: `${id}:compensate`, kind: "compensate", amountCents: STORE_PAY, done: true },
      ]);
      expect(releases(t)).toEqual([
        { holdId, amountCents: TOTAL, idempotencyKey: `${id}:overcap-cancel` },
      ]);
      expect(paid(t)).toEqual([
        {
          refType: "order",
          refId: id,
          vendorId,
          amountCents: STORE_PAY,
          reasonKind: "over_cap_cancel",
          idempotencyKey: `${id}:compensate`,
        },
      ]);
      expect(cancelled(t)).toEqual([
        { orderId: id, ref: d.ref, by, reason: "courier above the cap", refundCents: TOTAL },
      ]);
      expect(statusEvents(t, id).at(-1)).toMatchObject({
        to: "CANCELLED",
        actorKind: by,
        reason: "over_cap_cancel",
      });
      expect(offers(t)).toEqual([]);
    }
  });
});

type Call = (input: unknown, meta: unknown) => Promise<unknown>;
/** Runs `then` once delivery-service has refused; the function given back undoes it. */
function keepingRefusals(t: T, then: () => void): () => void {
  const stub = t.fakes.delivery.stub as unknown as Record<string, Call>;
  const real = must(stub["book"]);
  stub["book"] = async (input, m) => {
    try {
      return await real(input, m);
    } catch (error) {
      then();
      throw error;
    }
  };
  return () => {
    stub["book"] = real;
  };
}

/**
 * One try for a courier, stopped with its last quote's answer (a fee, or `refused`) in hand; the
 * function given back lets it go on and waits for its end.
 */
async function heldQuote(t: T, refused?: string): Promise<() => Promise<unknown>> {
  const stub = t.fakes.delivery.stub as unknown as Record<string, Call>;
  const real = must(stub["quote"]);
  let go: () => void = () => 0;
  const held = new Promise<void>((resolve) => (go = resolve));
  let left = refused === undefined ? 2 : 1;
  let reached: () => void = () => 0;
  const there = new Promise<void>((resolve) => (reached = resolve));
  stub["quote"] = async (input, m) => {
    const answer = refused === undefined ? await real(input, m) : undefined;
    left -= 1;
    if (left === 0) {
      reached();
      await held;
    }
    if (refused !== undefined) throw fakeError(refused as never);
    return answer;
  };
  const id = must(t.memory.state.orders[0]).id;
  const run = bookCourier(t.deps, id, SWEEP).catch(() => 0);
  await there;
  stub["quote"] = real;
  return () => {
    go();
    return run;
  };
}

/** Ready at the store with every courier refused, the flag on. */
async function refusedReady(t: T, code = "NO_COVERAGE"): Promise<DraftOut> {
  t.deps.noCourierOffer = true;
  t.control.fails.book = code;
  return ready(t);
}

/** Offered: the fifth refusal is at the sixth minute (test/courier-tries.test.ts). */
async function offered(t: T): Promise<DraftOut> {
  const d = await refusedReady(t);
  await sweeps(t, 6);
  expect(offers(t)).toHaveLength(1);
  return d;
}

/**
 * `book` answering afresh each time, as delivery-service does after a refusal (it keeps none under
 * its key; the fake does): a code refuses, none books. The keys asked for.
 */
function answeringAfresh(t: T, answer: () => string | undefined): string[] {
  const stub = t.fakes.delivery.stub as unknown as Record<string, Call>;
  const keys: string[] = [];
  stub["book"] = (input) => {
    const { idempotencyKey } = input as { idempotencyKey: string };
    keys.push(idempotencyKey);
    const code = answer();
    if (code !== undefined) return Promise.reject(fakeError(code as never));
    const booked = { deliveryId: uuidv7(t.now()), provider: "uber_direct", feeCents: 800 };
    return Promise.resolve({
      ...booked,
      status: "created",
      trackingUrl: "https://track.example.test/courier",
    });
  };
  return keys;
}

/** Uber says yes again, once the refused quote has run out (15 minutes): a fresh one is booked. */
const uberSaysYes = (t: T) => {
  delete t.control.fails.book;
  t.fakes.delivery.failNext("book", { code: "QUOTE_EXPIRED" });
};

const offerOf = (t: T, id: string) => courierTries(t.order(id))?.offer;

describe("NO_COURIER_OFFER_ENABLED", () => {
  it('off by default, "true" or "false" only; off at the top level and on staging', () => {
    const base = { SERVICE_NAME: "order-booking-service", LOG_LEVEL: "info", ENVIRONMENT: "local" };
    expect(checkEnv(Config, base).NO_COURIER_OFFER_ENABLED).toBe("false");
    expect(
      checkEnv(Config, { ...base, NO_COURIER_OFFER_ENABLED: "true" }).NO_COURIER_OFFER_ENABLED,
    ).toBe("true");
    expect(() => checkEnv(Config, { ...base, NO_COURIER_OFFER_ENABLED: "yes" })).toThrow(
      "NO_COURIER_OFFER_ENABLED",
    );
    const at = wrangler.indexOf('"env": {');
    expect(wrangler.slice(0, at)).toMatch(/"NO_COURIER_OFFER_ENABLED": "false"/);
    expect(wrangler.slice(at)).toMatch(/"NO_COURIER_OFFER_ENABLED": "false"/);
    expect(wrangler).not.toMatch(/"NO_COURIER_OFFER_ENABLED": "true"/);
  });

  it("off: no offer is made or saved, nothing answers it and nothing ends by itself", async () => {
    const t = setup();
    t.control.fails.book = "NO_COVERAGE";
    const d = await ready(t);
    await sweeps(t, 200);
    expect(offers(t)).toEqual([]);
    expect(Object.keys(must(courierTries(t.order(d.draftId)))).sort()).toEqual(
      ["done", "key", "kind", "lost", "nextAt", "refusals", "since", "told"].sort(),
    );
    for (const choice of ["pickup", "cancel"] as const) {
      expect((await refusal(choose(t, d.draftId, choice))).code).toBe("INVALID_TRANSITION");
    }
    expect(t.order(d.draftId)).toMatchObject({ status: "READY", courierPending: true });
    expect([releases(t), refunds(t), paid(t)]).toEqual([[], [], []]);
  });

  it("turned off with an offer open: that order is as it was before the flag, and answered again once on", async () => {
    const t = setup();
    const d = await offered(t);
    t.deps.noCourierOffer = false;
    expect((await refusal(choose(t, d.draftId, "cancel"))).code).toBe("INVALID_TRANSITION");
    await sweeps(t, 180);
    expect(t.order(d.draftId)).toMatchObject({ status: "READY", courierPending: true });
    t.deps.noCourierOffer = true;
    expect(await choose(t, d.draftId, "cancel")).toMatchObject({ status: "CANCELLED" });
    expect(offers(t)).toHaveLength(1);
  });
});

describe("the offer (D-241)", () => {
  for (const code of ["NO_COVERAGE", "COURIER_REFUSED"]) {
    it(`${code}: made at the fifth refusal, once, with two hours to answer and the right amounts`, async () => {
      const t = setup();
      const d = await refusedReady(t, code);
      await sweeps(t, 5);
      expect(books(t)).toHaveLength(4);
      expect(offers(t)).toEqual([]);
      await sweeps(t, 1);
      expect(books(t)).toHaveLength(5);
      const replyBy = new Date(t.now() + 2 * HOUR).toISOString();
      expect(offers(t)).toMatchObject([
        {
          idempotencyKey: `${d.draftId}:no_courier`,
          actor: { kind: "system" },
          data: {
            orderId: d.draftId,
            ref: d.ref,
            userId: USER,
            pickupRefundCents: DELIVERY,
            cancelRefundCents: TOTAL,
            replyBy,
          },
        },
      ]);
      expect(offerOf(t, d.draftId)).toEqual({ replyBy });
      // Staff are told as before, and the courier is looked for as before: 10, 20 and 30 minutes on.
      const before = books(t).length;
      await sweeps(t, 1);
      expect(t.alerts.map((a) => a.record["kind"])).toEqual(["courier_refused"]);
      await sweeps(t, 118);
      expect(books(t)).toHaveLength(before + 3);
      const order = t.order(d.draftId);
      expect(order).toMatchObject({ status: "READY", courierPending: true });
      for (const b of books(t)) {
        expect(b["idempotencyKey"]).toBe(`${d.draftId}:book:${b["quoteId"] as string}`);
      }
      expect(offers(t)).toHaveLength(1);
      expect([releases(t), refunds(t), paid(t)]).toEqual([[], [], []]);
    });
  }

  it("refused at the quote: offered too", async () => {
    const t = setup();
    t.deps.noCourierOffer = true;
    const d = await preparing(t);
    t.control.fails.quote = "NO_COVERAGE";
    await t.h.markReady({ ref: d.ref, actor: staff(), idempotencyKey: key() }, meta());
    await sweeps(t, 6);
    expect(offers(t)).toMatchObject([{ data: { orderId: d.draftId } }]);
    expect(books(t)).toEqual([]);
  });

  it("no refusal of Uber's, no offer: an outage, a lost answer, a request of ours, another courier", async () => {
    for (const code of ["UNAVAILABLE", "VALIDATION_FAILED", "NOT_FOUND", "CONFLICT", "FORBIDDEN"]) {
      const t = setup();
      await refusedReady(t, code);
      await sweeps(t, 200);
      expect(offers(t), code).toEqual([]);
    }
    const t = setup();
    keepingAnswers(t, () => {
      throw new Error("connection lost");
    });
    t.deps.noCourierOffer = true;
    await ready(t);
    await sweeps(t, 200);
    expect(offers(t)).toEqual([]);
  });

  it("refused five times or more before the flag was turned on: offered at its next refusal", async () => {
    const t = setup();
    t.control.fails.book = "NO_COVERAGE";
    await ready(t);
    await sweeps(t, 20);
    t.deps.noCourierOffer = true;
    await sweeps(t, 15);
    expect(offers(t)).toEqual([]);
    await sweeps(t, 1);
    expect(offers(t)).toHaveLength(1);
  });

  it("two tries at the same moment, both refused: one offer", async () => {
    const t = setup();
    const d = await refusedReady(t);
    await sweeps(t, 5);
    t.advance(MINUTE);
    await Promise.all([t.h.runDue(SWEEP), bookCourier(t.deps, d.draftId, SWEEP).catch(() => 0)]);
    expect(offers(t)).toHaveLength(1);
    await sweeps(t, 100);
    expect(offers(t)).toHaveLength(1);
  });

  it("an offer that could not be saved is not sent either, and is made at the next refusal", async () => {
    const t = setup();
    const d = await refusedReady(t);
    await sweeps(t, 5);
    t.advance(MINUTE);
    const tx = t.deps.store.tx.bind(t.deps.store);
    const down = keepingRefusals(t, () => {
      // The Worker stops between Uber's fifth refusal and the save that makes the offer.
      t.deps.store.tx = () => Promise.reject(new Error("stopped"));
    });
    await bookCourier(t.deps, d.draftId, SWEEP).catch(() => 0);
    t.deps.store.tx = tx;
    down();
    expect(offers(t)).toEqual([]);
    expect(offerOf(t, d.draftId)).toBeUndefined();
    await sweeps(t, 1);
    expect(offers(t)).toHaveLength(1);
    expect(offerOf(t, d.draftId)).toBeDefined();
  });

  it("a courier booked meanwhile closes it: no answer, no staff's cancel and no end at two hours", async () => {
    const t = setup();
    const d = await offered(t);
    uberSaysYes(t);
    await sweeps(t, 10);
    expect(t.order(d.draftId).deliveryId).toBeDefined();
    for (const choice of ["pickup", "cancel"] as const) {
      expect((await refusal(choose(t, d.draftId, choice))).code).toBe("INVALID_TRANSITION");
    }
    await sweeps(t, 150);
    expect(t.order(d.draftId).status).toBe("READY");
    expect([releases(t), refunds(t), paid(t), cancels(t)]).toEqual([[], [], [], []]);
  });

  it("while it is open, a courier too dear to absorb opens no second choice; one within the cap is booked", async () => {
    const t = setup();
    const d = await offered(t);
    // The refused quote has run out, and every new one is more than $15 above the fee shown.
    t.control.quotes = [2400];
    uberSaysYes(t);
    const asked = t.calls(t.fakes.delivery, "quote").length;
    await sweeps(t, 40);
    // Looked for still, but every ten minutes (two quotes a time), not every minute.
    const quotes = t.calls(t.fakes.delivery, "quote").length - asked;
    expect(quotes).toBeGreaterThan(2);
    expect(quotes).toBeLessThanOrEqual(10);
    expect(t.events("delivery.over_cap")).toEqual([]);
    expect(t.order(d.draftId)).toMatchObject({ status: "READY", courierPending: true });
    expect(t.order(d.draftId).overCap).toBeUndefined();
    t.control.quotes = [900];
    await sweeps(t, 10);
    expect(t.order(d.draftId)).toMatchObject({ deliveryBookedFeeCents: 900 });
  });

  it("a courier Hey Dovo would absorb takes its place: with no reply it is booked, nothing goes back (D-037)", async () => {
    const t = setup();
    const d = await offered(t);
    t.control.quotes = [2000];
    uberSaysYes(t);
    await sweeps(t, 11);
    expect(t.events("delivery.over_cap")).toHaveLength(1);
    expect(t.order(d.draftId)).toMatchObject({ status: "READY", courierPending: false });
    await sweeps(t, 200);
    expect(t.events("delivery.absorbed_over_cap")).toMatchObject([{ data: { cause: "no_reply" } }]);
    expect(t.order(d.draftId)).toMatchObject({ status: "READY", deliveryBookedFeeCents: 2000 });
    expect(offers(t)).toHaveLength(1);
    expect([releases(t), refunds(t), paid(t), cancels(t)]).toEqual([[], [], [], []]);
  });

  it("that question open: either answer still counts, as the over-cap one", async () => {
    for (const choice of ["pickup", "cancel"] as const) {
      const t = setup();
      const d = await offered(t);
      t.control.quotes = [2000];
      uberSaysYes(t);
      await sweeps(t, 11);
      expect(t.events("delivery.over_cap")).toHaveLength(1);
      const refundCents = choice === "pickup" ? DELIVERY : TOTAL;
      expect(await choose(t, d.draftId, choice)).toMatchObject({ refundCents });
      await sweeps(t, 10);
      expect(releases(t)).toMatchObject([{ amountCents: refundCents }]);
      expect(paid(t).map((p) => p["reasonKind"])).toEqual(
        choice === "cancel" ? ["over_cap_cancel"] : [],
      );
    }
  });

  for (const flag of ["on", "off as it was asked"] as const) {
    for (const by of ["paid", "absorbed"] as const) {
      it(`that question ${by} and its courier refused after all: two hours more, then ended once (flag ${flag})`, async () => {
        const t = setup();
        const d = await offered(t);
        const id = d.draftId;
        const first = Date.parse(must(offerOf(t, id)).replyBy);
        // Asked late in the offer's two hours.
        t.control.quotes = [2400];
        uberSaysYes(t);
        await sweeps(t, 100);
        t.control.quotes = [2000];
        t.deps.noCourierOffer = flag === "on";
        await sweepsUntil(t, () => t.events("delivery.over_cap").length > 0);
        t.deps.noCourierOffer = true;
        const { replyBy, extraCents } = must(t.order(id).overCap);
        expect(t.now()).toBeLessThan(first);
        t.control.fails.book = "NO_COVERAGE";
        if (by === "paid") await payExtra(t, id, "hold", extraCents);
        await sweepsUntil(t, () => t.now() > Math.max(first, replyBy.getTime()) + 5 * MINUTE);
        // Past the first offer's time, and the customer has just paid or been absorbed: not ended.
        expect(t.order(id)).toMatchObject({ status: "READY", courierPending: true });
        expect(Date.parse(must(offerOf(t, id)).replyBy)).toBe(replyBy.getTime() + 2 * HOUR);
        await sweepsUntil(t, () => t.now() > replyBy.getTime() + 2 * HOUR);
        await sweeps(t, 2);
        const refundCents = TOTAL + (by === "paid" ? extraCents : 0);
        expect(cancelled(t)).toMatchObject([{ by: "system", refundCents }]);
        expect(paid(t)).toMatchObject([{ amountCents: STORE_PAY, reasonKind: "no_courier" }]);
        await sweeps(t, 200);
        expect([offers(t).length, cancelled(t).length, paid(t).length]).toEqual([1, 1, 1]);
      });
    }
  }

  it("an over-cap question and the fifth refusal at the same moment: never both open", async () => {
    for (const first of ["ask", "refusal"] as const) {
      const t = setup();
      const d = await refusedReady(t);
      await sweeps(t, 5);
      t.order(d.draftId).bookingQuoteId = undefined;
      t.advance(MINUTE);
      t.control.quotes = [2400];
      // One try has its quote, too dear to absorb, in hand while the other is refused; the reverse.
      const ask = await heldQuote(t);
      const refused = await heldQuote(t, "NO_COVERAGE");
      const order = first === "ask" ? [ask, refused] : [refused, ask];
      for (const one of order) await one();
      expect([t.events("delivery.over_cap").length, offers(t).length], first).toEqual(
        first === "ask" ? [1, 0] : [0, 1],
      );
    }
  });

  it("paid partly with points: both amounts are the card's share (D-159)", async () => {
    const t = setup();
    t.deps.noCourierOffer = true;
    t.deps.pointsEnabled = true;
    t.control.fails.book = "NO_COVERAGE";
    const d = await confirmedWith(t, { pointsUsed: 2 });
    await t.h.accept({ ref: d.ref, actor: staff(), idempotencyKey: key() }, meta());
    await t.h.markReady({ ref: d.ref, actor: staff(), idempotencyKey: key() }, meta());
    await sweeps(t, 6);
    const pickupRefundCents = Math.floor((DELIVERY * (TOTAL - 200)) / TOTAL);
    expect(offers(t)).toMatchObject([
      { data: { pickupRefundCents, cancelRefundCents: TOTAL - 200 } },
    ]);
    expect(await choose(t, d.draftId, "pickup")).toMatchObject({ refundCents: pickupRefundCents });
    expect(releases(t)).toMatchObject([{ amountCents: pickupRefundCents }]);
  });
});

/** `order.ready` for the customer: the code they show at the counter. */
const codeOf = (t: T) =>
  must((must(t.events("order.ready").at(-1)).data as { pickupCode?: string }).pickupCode);

const searchStep = (id: string) => ({ key: `${id}:cancel-delivery`, kind: "cancel_delivery" });

/** Offered with the over-cap extra (200) paid first: the couriers refused the agreed quote. */
async function offeredWithExtra(t: T, by: "hold" | "link"): Promise<DraftOut> {
  t.control.quotes = [800, 1500, 1500];
  const d = await refusedReady(t);
  const oc = must(t.order(d.draftId).overCap);
  expect(oc.extraCents).toBe(200);
  if (by === "link") oc.extraPlan = { walletCents: 0, linkCents: 200 };
  await payExtra(t, d.draftId, by);
  await sweeps(t, 6);
  expect(offers(t)).toHaveLength(1);
  expect(must(t.order(d.draftId).overCap).extraPaid).toBe(true);
  return d;
}

const payExtra = (t: T, orderId: string, by: "hold" | "link", cents = 200) =>
  by === "hold"
    ? pinVerified(t, orderId, cents, must(t.order(orderId).overCap).extraSummaryHash, {})
    : t.deliver(walletPaymentsEvents["payment.succeeded"], {
        userId: USER,
        refType: "order",
        refId: orderId,
        amountCents: 200,
        method: "link",
      });

describe("the customer's answer", () => {
  it("pickup: the delivery fee and its tax back, a new code, and the order collected and charged", async () => {
    const t = setup();
    const d = await offered(t);
    const id = d.draftId;
    t.advance(MINUTE);
    const quoteId = must(t.order(id).bookingQuoteId);
    expect(await choose(t, id, "pickup")).toEqual({
      ref: d.ref,
      status: "READY_FOR_PICKUP",
      refundCents: DELIVERY,
    });
    const holdId = must(t.order(id).holdId);
    expect(releases(t)).toEqual([
      { holdId, amountCents: DELIVERY, idempotencyKey: `${id}:no-courier-pickup` },
    ]);
    // No courier may come for it any more: the refused booking is looked up once and none was made.
    expect(t.order(id).settlements).toMatchObject([
      { key: `${id}:no-courier-pickup`, kind: "release", done: true },
      { ...searchStep(id), quoteId, done: true },
    ]);
    expect(t.order(id)).toMatchObject({
      fulfilment: "pickup",
      courierPending: false,
      deliveryFeeTaxCents: 0,
      readyAt: new Date(t.now()),
      totals: { deliveryFeeCents: 0, totalCents: TOTAL - DELIVERY },
    });
    expect(t.order(id).bookingQuoteId).toBeUndefined();
    expect(must(t.events("order.ready").at(-1))).toMatchObject({
      idempotencyKey: `${id}:ready:pickup`,
      data: { fulfilment: "pickup", readyAt: new Date(t.now()).toISOString() },
    });
    expect(statusEvents(t, id).at(-1)).toMatchObject({
      to: "READY_FOR_PICKUP",
      actorKind: "user",
      reason: "no_courier_pickup",
    });
    const booked = books(t).length;
    // Past the offer's end: it is an ordinary pickup order now, with its own two hours to be collected.
    await sweeps(t, 100);
    expect(books(t)).toHaveLength(booked);
    expect([paid(t), cancels(t), cancelled(t)]).toEqual([[], [], []]);
    await t.h.verifyPickupCode(
      { ref: d.ref, pickupCode: codeOf(t), actor: staff(), idempotencyKey: key() },
      meta(),
    );
    expect(t.order(id).status).toBe("COMPLETED");
    expect(t.calls(t.fakes.wallet, "capture")).toMatchObject([
      { holdId, splits: { deliveryFeeShownCents: 0, itemsSubtotalCents: 1997 } },
    ]);
    expect(releases(t)).toHaveLength(1);
  });

  it("cancel: everything back, then the store paid with its own reason", async () => {
    const t = setup();
    const d = await offered(t);
    const id = d.draftId;
    expect(await choose(t, id, "cancel")).toEqual({
      ref: d.ref,
      status: "CANCELLED",
      refundCents: TOTAL,
    });
    const { holdId, vendorId } = t.order(id);
    expect(releases(t)).toEqual([
      { holdId, amountCents: TOTAL, idempotencyKey: `${id}:no-courier` },
    ]);
    expect(paid(t)).toEqual([
      {
        refType: "order",
        refId: id,
        vendorId,
        amountCents: STORE_PAY,
        reasonKind: "no_courier",
        idempotencyKey: `${id}:compensate`,
      },
    ]);
    expect(cancelled(t)).toEqual([
      { orderId: id, ref: d.ref, by: "user", reason: "no courier found", refundCents: TOTAL },
    ]);
    expect(statusEvents(t, id).at(-1)).toMatchObject({
      to: "CANCELLED",
      actorKind: "user",
      reason: "no_courier",
    });
    expect(t.order(id).settlements).toMatchObject([
      { key: `${id}:no-courier`, done: true },
      { key: `${id}:compensate`, reasonKind: "no_courier", done: true },
      { ...searchStep(id), done: true },
    ]);
    await sweeps(t, 200);
    expect([releases(t).length, paid(t).length, cancelled(t).length]).toEqual([1, 1, 1]);
    expect(cancels(t)).toEqual([]);
  });

  it("paid by link: refunds that carry the reason the customer is told by", async () => {
    for (const [choice, reasonKind, amountCents] of [
      ["pickup", "no_courier_pickup", DELIVERY],
      ["cancel", "no_courier", TOTAL],
    ] as const) {
      const t = setup();
      const d = await offered(t);
      const order = t.order(d.draftId);
      order.paidByLink = true;
      await choose(t, d.draftId, choice);
      expect(refunds(t)).toMatchObject([{ amountCents, reasonKind, refType: "order" }]);
      expect(releases(t)).toEqual([]);
    }
  });

  it("answered once: the same key gives the same answer, another key or person nothing", async () => {
    const t = setup();
    const d = await offered(t);
    const again = key();
    expect(
      (
        await refusal(
          t.h.chooseOverCapOption(
            { orderId: d.draftId, userId: OTHER_USER, choice: "cancel", idempotencyKey: key() },
            meta(),
          ),
        )
      ).code,
    ).toBe("NOT_FOUND");
    const first = await choose(t, d.draftId, "pickup", again);
    expect(await choose(t, d.draftId, "pickup", again)).toEqual(first);
    for (const choice of ["pickup", "cancel"] as const) {
      expect((await refusal(choose(t, d.draftId, choice))).code).toBe("INVALID_TRANSITION");
    }
    expect(releases(t)).toHaveLength(1);
    expect(paid(t)).toEqual([]);
  });

  it("both answers at the same second: the first one only", async () => {
    const t = setup();
    const d = await offered(t);
    const both = await Promise.allSettled([
      choose(t, d.draftId, "pickup"),
      choose(t, d.draftId, "cancel"),
    ]);
    expect(both.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(releases(t)).toHaveLength(1);
  });

  for (const by of ["hold", "link"] as const) {
    it(`an extra paid before (${by}): in both amounts, back once with either answer, never charged`, async () => {
      for (const choice of ["pickup", "cancel"] as const) {
        const t = setup();
        const d = await offeredWithExtra(t, by);
        const id = d.draftId;
        expect(offers(t)).toMatchObject([
          { data: { pickupRefundCents: DELIVERY + 200, cancelRefundCents: TOTAL + 200 } },
        ]);
        const refundCents = (choice === "pickup" ? DELIVERY : TOTAL) + 200;
        expect(await choose(t, id, choice)).toMatchObject({ refundCents });
        const extraBack = () =>
          by === "hold"
            ? releases(t).filter((r) => r["amountCents"] === undefined)
            : refunds(t).filter((r) => r["part"] === "delivery_extra");
        expect(extraBack()).toHaveLength(1);
        // The same payment reported again, and the order collected: nothing more of it moves.
        await payExtra(t, id, by).catch(() => undefined);
        await sweeps(t, 5);
        if (choice === "pickup") {
          await t.h.verifyPickupCode(
            { ref: d.ref, pickupCode: codeOf(t), actor: staff(), idempotencyKey: key() },
            meta(),
          );
          expect(t.calls(t.fakes.wallet, "capture")).toHaveLength(1);
          expect(t.calls(t.fakes.wallet, "capture")).not.toMatchObject([
            { splits: { deliveryFeeShownCents: 200 } },
          ]);
        }
        expect(extraBack(), choice).toHaveLength(1);
      }
    });
  }

  it("the store's pay from a step saved before D-264 is sent exactly as it was", async () => {
    const t = setup();
    const d = await offered(t);
    t.control.fails.compensateVendor = "UNAVAILABLE";
    await choose(t, d.draftId, "cancel");
    const step = must(t.order(d.draftId).settlements.find((s) => s.kind === "compensate"));
    delete (step as { reasonKind?: string }).reasonKind;
    delete t.control.fails.compensateVendor;
    const before = paid(t).length;
    await sweeps(t, 1);
    expect(paid(t).slice(before)).toMatchObject([
      { reasonKind: "over_cap_cancel", idempotencyKey: `${d.draftId}:compensate` },
    ]);
  });

  for (const choice of ["pickup", "cancel"] as const) {
    it(`${choice} while a courier is being booked: that courier is cancelled once, the money goes back once`, async () => {
      const t = setup();
      const d = await offered(t);
      const id = d.draftId;
      uberSaysYes(t);
      let answer: () => void = () => 0;
      const answering = new Promise<void>((resolve) => (answer = resolve));
      let asked: () => void = () => 0;
      const there = new Promise<void>((resolve) => (asked = resolve));
      let first = true;
      const booking = keepingAnswers(t, async () => {
        if (!first) return;
        first = false;
        asked();
        await answering;
      });
      t.advance(10 * MINUTE);
      const sweep = t.h.runDue(SWEEP);
      await there;
      const chosen = choose(t, id, choice);
      await chosen;
      answer();
      await sweep;
      await sweeps(t, 3);
      // Asked under one key, so delivery-service cancels it once (D-239): by the search, then by the
      // booking's own answer.
      expect(new Set(cancels(t).map((c) => JSON.stringify(c)))).toEqual(
        new Set([
          JSON.stringify({
            deliveryId: booking.courier(),
            idempotencyKey: `${id}:cancel-delivery`,
          }),
        ]),
      );
      expect(booking.kept.size).toBe(1);
      expect(releases(t)).toHaveLength(1);
      expect(t.order(id)).toMatchObject({
        status: choice === "pickup" ? "READY_FOR_PICKUP" : "CANCELLED",
      });
      expect(t.order(id).deliveryId).toBeUndefined();
      expect(t.order(id).settlements.every((s) => s.done === true)).toBe(true);
    });

    it(`the courier's answer saved just before "${choice}": the delivery goes on, nothing goes back`, async () => {
      const t = setup();
      const d = await offered(t);
      uberSaysYes(t);
      await sweeps(t, 10);
      expect((await refusal(choose(t, d.draftId, choice))).code).toBe("INVALID_TRANSITION");
      expect([releases(t), paid(t), cancels(t)]).toEqual([[], [], []]);
    });
  }

  it("a courier's event names one: before the answer the delivery goes on, after it changes nothing", async () => {
    const assigned = (t: T, orderId: string) =>
      t.deliver(deliveryServiceEvents["delivery.assigned"], {
        deliveryId: uuidv7(t.now()),
        orderId,
        provider: "uber_direct",
        trackingUrl: "https://track.example.test/courier",
      });
    const t = setup();
    const d = await offered(t);
    await assigned(t, d.draftId);
    expect(t.order(d.draftId).status).toBe("COURIER_ASSIGNED");
    expect(offerOf(t, d.draftId)).toBeUndefined();
    for (const choice of ["pickup", "cancel"] as const) {
      expect((await refusal(choose(t, d.draftId, choice))).code).toBe("INVALID_TRANSITION");
    }
    await sweeps(t, 150);
    expect(t.order(d.draftId).status).toBe("COURIER_ASSIGNED");

    const u = setup();
    const e = await offered(u);
    await choose(u, e.draftId, "pickup");
    const before = JSON.stringify(u.order(e.draftId));
    await assigned(u, e.draftId);
    expect(JSON.stringify(u.order(e.draftId))).toBe(before);
  });

  it("the booking's answer lost, then cancelled: the customer's money first, then that courier", async () => {
    const t = setup();
    const d = await offered(t);
    uberSaysYes(t);
    let down = true;
    const booking = keepingAnswers(t, () => {
      if (down) throw new Error("connection lost");
    });
    await sweeps(t, 10);
    expect(booking.kept.size).toBe(1);
    await choose(t, d.draftId, "cancel");
    expect(releases(t)).toHaveLength(1);
    expect(paid(t)).toHaveLength(1);
    down = false;
    await sweeps(t, 1);
    expect(cancels(t)).toMatchObject([{ deliveryId: booking.courier() }]);
  });
});

/** The offer's end: the order's own two hours, whenever the refusals came. */
const replyByOf = (t: T, id: string) => Date.parse(must(offerOf(t, id)).replyBy);
const sweepAt = async (t: T, at: number) => {
  t.advance(at - t.now());
  await t.h.runDue(SWEEP);
};

describe("no answer in time", () => {
  const ended = (t: T, d: DraftOut) => {
    const id = d.draftId;
    expect(t.order(id).status).toBe("CANCELLED");
    expect(releases(t)).toMatchObject([{ amountCents: TOTAL, idempotencyKey: `${id}:no-courier` }]);
    expect(paid(t)).toMatchObject([
      { amountCents: STORE_PAY, reasonKind: "no_courier", idempotencyKey: `${id}:compensate` },
    ]);
    // Worded by agent-orchestrator as a delivery that could not be made (its src/updates.ts).
    expect(cancelled(t)).toEqual([
      { orderId: id, ref: d.ref, by: "system", reason: "delivery failed", refundCents: TOTAL },
    ]);
    expect(statusEvents(t, id).at(-1)).toMatchObject({
      to: "CANCELLED",
      actorKind: "system",
      reason: "no_courier",
    });
    expect(t.order(id).settlements.every((s) => s.done === true)).toBe(true);
    // Uber's no was heard just now: the booking is not asked about again.
    expect(t.order(id).settlements.map((s) => s.kind)).toEqual(["release", "compensate"]);
  };

  it("not at replyBy, but right after it: cancelled once, everything back, the store paid", async () => {
    const t = setup();
    const d = await offered(t);
    const end = replyByOf(t, d.draftId);
    await sweepAt(t, end);
    expect(t.order(d.draftId).status).toBe("READY");
    expect([releases(t), paid(t)]).toEqual([[], []]);
    await sweepAt(t, end + 1);
    ended(t, d);
    await sweeps(t, 120);
    ended(t, d);
    expect(offers(t)).toHaveLength(1);
    expect((await refusal(choose(t, d.draftId, "pickup"))).code).toBe("INVALID_TRANSITION");
  });

  it("an answer after replyBy that comes before the sweep still counts", async () => {
    const t = setup();
    const d = await offered(t);
    t.advance(replyByOf(t, d.draftId) + 30_000 - t.now());
    await choose(t, d.draftId, "pickup");
    await sweeps(t, 5);
    expect(t.order(d.draftId).status).toBe("READY_FOR_PICKUP");
    expect(paid(t)).toEqual([]);
  });

  it("no booking left open: cancelled without asking for a courier again", async () => {
    const t = setup();
    t.deps.noCourierOffer = true;
    const d = await preparing(t);
    t.control.fails.quote = "NO_COVERAGE";
    await t.h.markReady({ ref: d.ref, actor: staff(), idempotencyKey: key() }, meta());
    await sweeps(t, 6);
    const end = replyByOf(t, d.draftId);
    await sweepAt(t, end);
    const asked = t.calls(t.fakes.delivery, "quote").length;
    await sweepAt(t, end + 1);
    ended(t, d);
    expect(t.calls(t.fakes.delivery, "quote")).toHaveLength(asked);
    expect(books(t)).toEqual([]);
  });

  it("the last question books a courier: the delivery goes on, nothing goes back", async () => {
    const t = setup();
    const d = await offered(t);
    let code: string | undefined = "NO_COVERAGE";
    const keys = answeringAfresh(t, () => code);
    const end = replyByOf(t, d.draftId);
    await sweepAt(t, end - MINUTE);
    code = undefined;
    await sweepAt(t, end + 1);
    // The same quote under its own key, so never a second courier.
    expect(new Set(keys).size).toBe(1);
    expect(t.order(d.draftId)).toMatchObject({ status: "READY", courierPending: false });
    expect(t.order(d.draftId).deliveryId).toBeDefined();
    await sweeps(t, 30);
    expect([releases(t), paid(t), cancels(t), cancelled(t)]).toEqual([[], [], [], []]);
  });

  it("the booking's answer unknown for hours: never cancelled; the courier it had made is kept", async () => {
    const t = setup();
    const d = await offered(t);
    uberSaysYes(t);
    let down = true;
    const booking = keepingAnswers(t, () => {
      if (down) throw new Error("connection lost");
    });
    await sweeps(t, 6 * 60);
    expect(t.order(d.draftId)).toMatchObject({ status: "READY", courierPending: true });
    expect([releases(t), paid(t), cancelled(t)]).toEqual([[], [], []]);
    down = false;
    await sweeps(t, 11);
    expect(t.order(d.draftId).deliveryId).toBe(booking.courier());
    expect([releases(t), paid(t), cancels(t)]).toEqual([[], [], []]);
  });

  it("delivery-service down past replyBy: not cancelled; then a refusal: cancelled, once", async () => {
    for (const refusedAs of ["QUOTE_EXPIRED", "NO_COVERAGE", "COURIER_REFUSED", "NOT_FOUND"]) {
      const t = setup();
      const d = await offered(t);
      let code = "UNAVAILABLE";
      const keys = answeringAfresh(t, () => code);
      await sweeps(t, 6 * 60);
      expect(t.order(d.draftId).status).toBe("READY");
      expect([releases(t), paid(t), cancelled(t)]).toEqual([[], [], []]);
      // Asked every ten minutes, not every minute, though the offer is over.
      const before = keys.length;
      await sweeps(t, 60);
      expect(keys.length - before).toBe(6);
      code = refusedAs;
      await sweeps(t, 11);
      ended(t, d);
      expect(cancels(t)).toEqual([]);
    }
  });

  it("another courier has the order (CONFLICT): it may be on its way, so never cancelled here", async () => {
    const t = setup();
    const d = await offered(t);
    answeringAfresh(t, () => "CONFLICT");
    await sweeps(t, 6 * 60);
    expect(t.order(d.draftId).status).toBe("READY");
    expect(await choose(t, d.draftId, "cancel")).toMatchObject({ status: "CANCELLED" });
  });

  it("another try's booking still on its way as the time ends: its answer first", async () => {
    const t = setup();
    t.deps.noCourierOffer = true;
    const d = await preparing(t);
    t.control.fails.quote = "NO_COVERAGE";
    await t.h.markReady({ ref: d.ref, actor: staff(), idempotencyKey: key() }, meta());
    await sweeps(t, 6);
    t.advance(replyByOf(t, d.draftId) + 1 - t.now());
    // As this sweep read it, before the other one had a quote.
    const read = structuredClone(t.order(d.draftId));
    delete t.control.fails.quote;
    let answer: () => void = () => 0;
    const answering = new Promise<void>((resolve) => (answer = resolve));
    let asked: () => void = () => 0;
    const there = new Promise<void>((resolve) => (asked = resolve));
    const booking = keepingAnswers(t, async () => {
      asked();
      await answering;
    });
    const other = bookCourier(t.deps, d.draftId, SWEEP);
    await there;
    await noCourierTimeout(t.deps, read, SWEEP);
    expect(t.order(d.draftId).status).toBe("READY");
    answer();
    await other;
    expect(t.order(d.draftId).deliveryId).toBe(booking.courier());
    expect([releases(t), paid(t), cancels(t)]).toEqual([[], [], []]);
  });

  it("two sweeps at the same moment: once", async () => {
    const t = setup();
    const d = await offered(t);
    t.advance(replyByOf(t, d.draftId) + 1 - t.now());
    await Promise.all([t.h.runDue(SWEEP), t.h.runDue(SWEEP), t.h.runDue(SWEEP)]);
    ended(t, d);
  });

  it("an answer at the same second as the sweep: one of them, its money once", async () => {
    for (const choice of ["pickup", "cancel"] as const) {
      for (const first of ["answer", "sweep"] as const) {
        const t = setup();
        const d = await offered(t);
        t.advance(replyByOf(t, d.draftId) + 1 - t.now());
        const answer = () => choose(t, d.draftId, choice).catch(() => undefined);
        const sweep = () => t.h.runDue(SWEEP);
        await Promise.all(first === "answer" ? [answer(), sweep()] : [sweep(), answer()]);
        await sweeps(t, 3);
        const { status } = t.order(d.draftId);
        expect(["CANCELLED", "READY_FOR_PICKUP"]).toContain(status);
        expect(releases(t)).toHaveLength(1);
        expect(paid(t)).toHaveLength(status === "CANCELLED" ? 1 : 0);
        expect(cancelled(t)).toHaveLength(status === "CANCELLED" ? 1 : 0);
      }
    }
  });

  it("the wallet down as it ends: each step taken later, under the same key, once", async () => {
    const t = setup();
    const d = await offered(t);
    t.control.fails.release = "UNAVAILABLE";
    await sweepAt(t, replyByOf(t, d.draftId) + 1);
    expect(t.order(d.draftId).status).toBe("CANCELLED");
    expect(paid(t)).toEqual([]);
    expect(new Set(releases(t).map((r) => r["idempotencyKey"]))).toEqual(
      new Set([`${d.draftId}:no-courier`]),
    );
    delete t.control.fails.release;
    t.control.fails.compensateVendor = "UNAVAILABLE";
    await sweeps(t, 1);
    delete t.control.fails.compensateVendor;
    const [sent, sentPay] = [releases(t).length, paid(t).length];
    await sweeps(t, 1);
    expect([releases(t).length, paid(t).length]).toEqual([sent, sentPay + 1]);
    await sweeps(t, 5);
    expect([releases(t).length, paid(t).length]).toEqual([sent, sentPay + 1]);
    expect(new Set(paid(t).map((c) => c["idempotencyKey"]))).toEqual(
      new Set([`${d.draftId}:compensate`]),
    );
    expect(cancelled(t)).toHaveLength(1);
  });

  it("an order with an extra paid: the extra back too", async () => {
    const t = setup();
    const d = await offeredWithExtra(t, "hold");
    await sweepAt(t, replyByOf(t, d.draftId) + 1);
    expect(cancelled(t)).toMatchObject([{ refundCents: TOTAL + 200, reason: "delivery failed" }]);
    expect(releases(t).map((r) => r["idempotencyKey"])).toEqual([
      `${d.draftId}:no-courier`,
      `${d.draftId}:release-extra`,
    ]);
  });
});

const staffCancel = (
  t: T,
  refId: string,
  options: { confirm?: boolean; idempotencyKey?: string } = {},
) =>
  t.h.cancel(
    {
      refId,
      by: "staff",
      cause: "no_courier",
      reason: "no courier",
      confirm: options.confirm ?? true,
      idempotencyKey: options.idempotencyKey ?? key(),
    },
    meta(),
  );

describe('staff\'s cancel with cause "no_courier"', () => {
  it("only once the offer was sent and no courier is booked", async () => {
    const t = setup();
    const d = await refusedReady(t);
    await sweeps(t, 5);
    for (const confirm of [false, true]) {
      expect((await refusal(staffCancel(t, d.draftId, { confirm }))).code).toBe(
        "INVALID_TRANSITION",
      );
    }
    await sweeps(t, 1);
    uberSaysYes(t);
    await sweeps(t, 10);
    expect(t.order(d.draftId).deliveryId).toBeDefined();
    for (const confirm of [false, true]) {
      expect((await refusal(staffCancel(t, d.draftId, { confirm }))).code).toBe(
        "INVALID_TRANSITION",
      );
    }
    expect([releases(t), paid(t), cancelled(t)]).toEqual([[], [], []]);
  });

  it("the preview gives everything back and changes nothing; confirmed, once for its key", async () => {
    const t = setup();
    const d = await offered(t);
    const id = d.draftId;
    const before = JSON.stringify(t.order(id));
    expect(await staffCancel(t, id, { confirm: false })).toEqual({
      cancelled: false,
      refundCents: TOTAL,
      keptCents: 0,
    });
    expect(JSON.stringify(t.order(id))).toBe(before);
    const again = key();
    const out = { cancelled: true, refundCents: TOTAL, keptCents: 0 };
    expect(await staffCancel(t, id, { idempotencyKey: again })).toEqual(out);
    expect(await staffCancel(t, id, { idempotencyKey: again })).toEqual(out);
    expect(releases(t)).toMatchObject([{ amountCents: TOTAL, idempotencyKey: `${id}:no-courier` }]);
    expect(paid(t)).toMatchObject([{ amountCents: STORE_PAY, reasonKind: "no_courier" }]);
    expect(cancelled(t)).toMatchObject([{ by: "staff", refundCents: TOTAL }]);
    expect(statusEvents(t, id).at(-1)).toMatchObject({ to: "CANCELLED", reason: "no_courier" });
    expect((await refusal(staffCancel(t, id))).code).toBe("INVALID_TRANSITION");
  });

  it("another state, a booking or an unknown id: refused; the flag off: UNAVAILABLE, as today", async () => {
    const t = setup();
    t.deps.noCourierOffer = true;
    const d = await preparing(t);
    expect((await refusal(staffCancel(t, d.draftId))).code).toBe("INVALID_TRANSITION");
    expect((await refusal(staffCancel(t, uuidv7()))).code).toBe("NOT_FOUND");
    const b = await bookingDraft(t);
    for (const on of [true, false]) {
      t.deps.bookingsLifecycle = on;
      expect((await refusal(staffCancel(t, b.draftId))).code).toBe("INVALID_TRANSITION");
    }
    const u = setup();
    const e = await offered(u);
    u.deps.noCourierOffer = false;
    for (const confirm of [false, true]) {
      expect((await refusal(staffCancel(u, e.draftId, { confirm }))).code).toBe("UNAVAILABLE");
    }
    expect(u.order(e.draftId).status).toBe("READY");
  });

  it("an open over-cap choice is not this offer: refused", async () => {
    const t = setup();
    t.deps.noCourierOffer = true;
    t.control.quotes = [800, 1500, 1500];
    const d = await ready(t);
    expect(t.events("delivery.over_cap")).toHaveLength(1);
    expect((await refusal(staffCancel(t, d.draftId))).code).toBe("INVALID_TRANSITION");
  });

  it("at the same second as the customer's answer, and as the sweep: one of them, its money once", async () => {
    for (const other of ["pickup", "cancel", "sweep"] as const) {
      const t = setup();
      const d = await offered(t);
      if (other === "sweep") t.advance(replyByOf(t, d.draftId) + 1 - t.now());
      await Promise.all([
        staffCancel(t, d.draftId).catch(() => undefined),
        other === "sweep" ? t.h.runDue(SWEEP) : choose(t, d.draftId, other).catch(() => undefined),
      ]);
      await sweeps(t, 3);
      const over = t.order(d.draftId).status === "CANCELLED" ? 1 : 0;
      expect([releases(t).length, paid(t).length, cancelled(t).length], other).toEqual([
        1,
        over,
        over,
      ]);
    }
  });

  it("the ordinary staff cancel of an offered order is what it was", async () => {
    const t = setup();
    const d = await offered(t);
    const out = await t.h.cancel(
      { refId: d.draftId, by: "staff", reason: "asked", confirm: true, idempotencyKey: key() },
      meta(),
    );
    expect(out).toMatchObject({ cancelled: true });
    expect((out as { keptCents: number }).keptCents).toBeGreaterThan(0);
    expect(paid(t)).toEqual([]);
  });
});
