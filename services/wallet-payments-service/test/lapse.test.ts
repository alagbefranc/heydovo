import { describe, expect, it } from "vitest";

import { SYSTEM } from "../src/deps";
import { uuidv7 } from "../src/lib/ids";
import { LAPSE_ALERT_PAGE, LAPSED_DAILY_AT_MS } from "../src/lapse";
import type { HoldRow } from "../src/store";
import type { LinkIntent } from "../src/stripe";
import { CARD, harness, key, meta, NOW, placeHold, splits, USER, withCard } from "./helpers";
import type { Harness } from "./helpers";

/**
 * Lapsing authorisations (D-165; D-152 amendment, 2026-12-08). Stripe cancels an uncaptured card
 * authorisation about 7 days after it was made: a PIN hold on a saved card (manual capture) or a
 * payment link authorised on our page (`link_auth`, whose `capture_before` the wallet keeps).
 * order-booking ends an order holding one at 6 days; the wallet is the backstop:
 * - every such hold still `held` within 48 hours of its lapse is logged at error for ops
 *   (`hold_lapsing`: the hold id, its kind and the hours left, nothing personal), once an hour;
 * - a release after the lapse is recorded as the release it is (Stripe already let the money go),
 *   never CONFLICT; a capture after it stays refused, and is logged (`capture_after_lapse`).
 */

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

type Line = Record<string, unknown>;
const parsed = (t: Harness): Line[] => t.logs.map((l) => JSON.parse(l) as Line);
const lapsing = (t: Harness) => parsed(t).filter((l) => l["code"] === "hold_lapsing");
const lapsed = (t: Harness) => parsed(t).filter((l) => l["code"] === "hold_lapsed_still_held");
/** One minute's run, at the cron's scheduled time (here the harness clock). */
const run = (t: Harness) => t.h.alertLapsingHolds(uuidv7(), t.now());

/** A trades job: $70 of work at 8% and the $2.50 fee: 7283 on the card (test/holds.test.ts). */
const TRADES = splits({
  itemsSubtotalCents: 7000,
  commissionBps: 800,
  commissionCents: 560,
  serviceFeeCents: 250,
  feesTaxCents: 33,
  deliveryFeeShownCents: 0,
  deliveryBookedFeeCents: undefined,
  deliveryProvider: undefined,
});

/** The daily minute at or after `from` (ms). */
const nextDailyMinute = (from: number) => {
  const sinceMidnight = (((from - LAPSED_DAILY_AT_MS) % DAY) + DAY) % DAY;
  return sinceMidnight === 0 ? from : from + DAY - sinceMidnight;
};

const holdOf = (t: Harness, id: string) => {
  const h = t.db.state.holds.find((x) => x.id === id);
  if (h === undefined) throw new Error("no hold");
  return h;
};
const piOf = (t: Harness, holdId: string) => holdOf(t, holdId).stripePaymentIntentId ?? "";
const releasedEvents = (t: Harness, holdId: string) =>
  t.db.eventsOf("hold.released").filter((e) => (e.data as { holdId: string }).holdId === holdId);

/** A hold row as the wallet writes one, put straight in the store (a link's, or one to vary). */
async function putHold(t: Harness, over: Partial<HoldRow> & Pick<HoldRow, "kind">) {
  const row: HoldRow = {
    id: uuidv7(),
    userId: USER,
    refType: "order",
    refId: uuidv7(),
    part: "order",
    heldCents: 2000,
    amountCents: 2000,
    pointsUsed: 0,
    stripePaymentIntentId: `pi_fake${uuidv7().replaceAll("-", "")}`,
    status: "held",
    capturedCents: 0,
    refundedCents: 0,
    pointsReturned: 0,
    pointsEarned: 0,
    pointsClawedBack: 0,
    itemsSubtotalCents: 0,
    vendorTaxCents: 0,
    commissionCents: 0,
    createdAt: new Date(NOW),
    ...over,
  };
  await t.db.store.tx(SYSTEM, (tx) => tx.insertHold(row), "write");
  return row;
}

/** A `link_auth` hold and its PaymentIntent at Stripe, authorised (D-152). */
async function linkAuthHold(t: Harness, over: Partial<HoldRow> = {}) {
  const row = await putHold(t, {
    kind: "link_auth",
    captureBefore: new Date(NOW + 7 * DAY),
    ...over,
  });
  const intent: LinkIntent = {
    id: row.stripePaymentIntentId ?? "",
    status: "requires_capture",
    amountCents: row.heldCents,
    amountCapturableCents: row.heldCents,
    amountReceivedCents: 0,
    amountRefundedCents: 0,
    currency: "cad",
    captureMethod: "manual",
    purpose: "order_link",
    holdId: row.id,
    clientSecret: `${row.stripePaymentIntentId ?? ""}_secret_fake`,
    authorisedAt: NOW,
  };
  t.stripe.putLinkIntent(intent);
  return row;
}

function seedPoints(t: Harness, points: number) {
  t.db.seed.points({
    id: uuidv7(),
    userId: USER,
    kind: "earn",
    points,
    entryKey: `seed:${uuidv7()}`,
    availableAt: new Date(NOW - DAY),
    createdAt: new Date(NOW - 8 * DAY),
  });
}

describe("the lapse alert: every authorisation still held within 48 hours of its lapse (D-165)", () => {
  it("a PIN hold lapses 7 days after it was made: logged at 48 hours before, not at 48 hours and 1 ms", async () => {
    const t = harness();
    withCard(t);
    const { holdId } = await placeHold(t);
    t.advance(7 * DAY - 48 * HOUR - 1);
    expect(await run(t)).toBe(0);
    expect(lapsing(t)).toEqual([]);
    t.advance(1);
    expect(await run(t)).toBe(1);
    expect(lapsing(t)).toEqual([
      expect.objectContaining({
        level: "error",
        code: "hold_lapsing",
        holdId,
        kind: "card",
        hoursLeft: 48,
      }),
    ]);
  });

  it("a link authorisation lapses at its capture_before (the bank's authorisation plus 7 days), not 7 days after the hold row", async () => {
    const t = harness();
    // Authorised a day before the hold was written (its webhook late, the sweep settled it).
    const row = await linkAuthHold(t, { captureBefore: new Date(NOW + 6 * DAY) });
    t.advance(4 * DAY - 1);
    expect(await run(t)).toBe(0);
    t.advance(1);
    expect(await run(t)).toBe(1);
    expect(lapsing(t)).toEqual([
      expect.objectContaining({ holdId: row.id, kind: "link_auth", hoursLeft: 48 }),
    ]);
  });

  it("captured, released and paid-at-once holds never alert; a hold released in part still does (its authorisation is live)", async () => {
    const t = harness();
    withCard(t);
    const captured = await placeHold(t);
    await t.h.capture({ holdId: captured.holdId, splits: splits(), idempotencyKey: key() }, meta());
    const released = await placeHold(t);
    await t.h.release({ holdId: released.holdId, idempotencyKey: key() }, meta());
    const part = await placeHold(t);
    await t.h.release({ holdId: part.holdId, amountCents: 1000, idempotencyKey: key() }, meta());
    // A booking charged at once (`link`): the money is in user_hold, nothing lapses.
    await putHold(t, { kind: "link", refType: "booking" });
    await linkAuthHold(t, { status: "released", amountCents: 0 });
    t.advance(5 * DAY);
    expect(await run(t)).toBe(1);
    expect(lapsing(t).map((l) => l["holdId"])).toEqual([part.holdId]);
  });

  it("a booking's PIN hold is never told: after its lapse the job is charged off-session (D-089 item 3), so nothing is lost; a booking's link authorisation is told", async () => {
    const t = harness();
    withCard(t);
    await placeHold(t, { refType: "booking", amountCents: 8000 });
    const order = await placeHold(t);
    const bookingLink = await linkAuthHold(t, { refType: "booking" });
    t.advance(5 * DAY);
    expect(await run(t)).toBe(2);
    expect(lapsing(t).map((l) => l["holdId"])).toEqual(
      [order.holdId, bookingLink.id].sort((a, b) => (a < b ? -1 : 1)),
    );
  });

  it("the minute is the cron's scheduled time, not the clock once the sweep is done: a run whose sweep took 70 seconds still tells its hour, once", async () => {
    const t = harness();
    withCard(t);
    const { holdId } = await placeHold(t);
    const scheduled = NOW + 5 * DAY;
    t.advance(5 * DAY + 70_000);
    expect(await t.h.alertLapsingHolds(uuidv7(), scheduled)).toBe(1);
    expect(lapsing(t)).toEqual([expect.objectContaining({ holdId, hoursLeft: 48 })]);
    t.advance(MIN);
    expect(await t.h.alertLapsingHolds(uuidv7(), scheduled + MIN)).toBe(0);
  });

  it("once a day, in a fixed minute, every hold past its lapse and still held is logged (hold id and kind only); never a booking's PIN hold", async () => {
    const t = harness();
    withCard(t);
    const order = await placeHold(t);
    await placeHold(t, { refType: "booking", amountCents: 8000 });
    const bookingLink = await linkAuthHold(t, { refType: "booking" });
    // Not lapsed yet (held late: its bank authorised it a day before the next day).
    await linkAuthHold(t, { captureBefore: new Date(NOW + 9 * DAY) });
    // From the lapse, a whole day of minutes: one line per hold, all in the one fixed minute.
    t.advance(7 * DAY);
    const minutes: number[] = [];
    for (let minute = 0; minute < 24 * 60; minute += 1) {
      const before = lapsed(t).length;
      await run(t);
      if (lapsed(t).length > before) minutes.push(t.now());
      t.advance(MIN);
    }
    expect(minutes).toEqual([nextDailyMinute(NOW + 7 * DAY)]);
    const lines = lapsed(t);
    expect(lines.map((l) => [l["holdId"], l["kind"]]).sort()).toEqual(
      [
        [order.holdId, "card"],
        [bookingLink.id, "link_auth"],
      ].sort(),
    );
    for (const line of lines) {
      expect(line["level"]).toBe("error");
      expect(Object.keys(line).sort()).toEqual([
        "code",
        "correlationId",
        "holdId",
        "kind",
        "level",
        "message",
        "service",
        "time",
      ]);
    }
  });

  it("the daily line is bounded like the alert: at most a page, the earliest lapse first, and a full page said", async () => {
    const t = harness();
    const first = [];
    for (let i = 0; i < LAPSE_ALERT_PAGE; i += 1)
      first.push((await linkAuthHold(t, { captureBefore: new Date(NOW + DAY) })).id);
    const last = await linkAuthHold(t, { captureBefore: new Date(NOW + DAY + HOUR) });
    t.advance(nextDailyMinute(NOW + 2 * DAY) - NOW);
    await run(t);
    const told = lapsed(t).map((l) => l["holdId"]);
    expect(told.sort()).toEqual([...first].sort());
    expect(told).not.toContain(last.id);
    expect(parsed(t).filter((l) => l["code"] === "hold_lapsed_page_full")).toEqual([
      expect.objectContaining({ level: "error", count: LAPSE_ALERT_PAGE }),
    ]);
  });

  it("once an hour per hold, nothing stored: in the first minute of each hour from 48 hours before; none once it lapsed", async () => {
    const t = harness();
    withCard(t);
    await placeHold(t);
    t.advance(5 * DAY);
    for (let minute = 0; minute <= 120; minute += 1) {
      await run(t);
      t.advance(MIN);
    }
    expect(lapsing(t).map((l) => l["hoursLeft"])).toEqual([48, 47, 46]);
    t.logs.length = 0;
    // The last hour before the lapse is told; the lapse itself and after it are not (the release
    // records it then, and a capture is refused and logged). From 2 hours and a minute into the
    // window to 1 hour before the lapse:
    t.advance(45 * HOUR - MIN);
    expect(await run(t)).toBe(1);
    expect(lapsing(t).map((l) => l["hoursLeft"])).toEqual([1]);
    t.advance(HOUR);
    expect(await run(t)).toBe(0);
    t.advance(HOUR);
    expect(await run(t)).toBe(0);
  });

  it("the line names the hold, its kind and the hours left: never the customer, an amount, a card or Stripe's ids", async () => {
    const t = harness();
    withCard(t);
    const { holdId, refId } = await placeHold(t, { amountCents: 4321 });
    t.advance(5 * DAY);
    await run(t);
    const [line] = lapsing(t);
    expect(Object.keys(line ?? {}).sort()).toEqual([
      "code",
      "correlationId",
      "holdId",
      "hoursLeft",
      "kind",
      "level",
      "message",
      "service",
      "time",
    ]);
    expect(line).toMatchObject({ holdId, kind: "card", hoursLeft: 48 });
    const raw = t.logs.find((l) => l.includes("hold_lapsing")) ?? "";
    for (const personal of [USER, refId, CARD, piOf(t, holdId), "pm_", "cus_", "pi_"])
      expect(raw).not.toContain(personal);
  });

  it("bounded: one run reads at most a page, the soonest lapse first, and says when the page was full", async () => {
    const t = harness();
    // A page of holds lapsing at NOW + 7 days and one an hour later: 47 and 48 hours left at
    // NOW + 5 days + 1 hour, both in their alert minute.
    const soon = [];
    for (let i = 0; i < LAPSE_ALERT_PAGE; i += 1) soon.push((await linkAuthHold(t)).id);
    const later = await linkAuthHold(t, { captureBefore: new Date(NOW + 7 * DAY + HOUR) });
    t.advance(5 * DAY + HOUR);
    expect(await run(t)).toBe(LAPSE_ALERT_PAGE);
    const told = lapsing(t).map((l) => l["holdId"]);
    expect(told.sort()).toEqual([...soon].sort());
    expect(told).not.toContain(later.id);
    expect(parsed(t).filter((l) => l["code"] === "hold_lapsing_page_full")).toEqual([
      expect.objectContaining({ level: "error", count: LAPSE_ALERT_PAGE }),
    ]);
  });
});

describe("a release after the authorisation lapsed is recorded as the release it is (D-152 amendment)", () => {
  it("a PIN hold Stripe let lapse: released exactly as a release Stripe accepts (state, events, points back, no ledger post); the same key answers the same", async () => {
    const t = harness();
    withCard(t);
    seedPoints(t, 5);
    const lapsed = await placeHold(t, { amountCents: 4882, pointsUsed: 2 });
    const control = await placeHold(t, { amountCents: 4882, pointsUsed: 2 });
    expect(await t.h.pointsOf(USER)).toEqual({ available: 1, arriving: 0 });
    t.stripe.lapse(piOf(t, lapsed.holdId));
    const k = key();
    const answer = await t.h.release({ holdId: lapsed.holdId, idempotencyKey: k }, meta());
    expect(answer).toEqual({ holdId: lapsed.holdId, releasedCents: 4882 });
    await t.h.release({ holdId: control.holdId, idempotencyKey: key() }, meta());

    const same = (h: HoldRow) => ({
      ...h,
      id: "",
      refId: "",
      stripePaymentIntentId: "",
    });
    expect(same(holdOf(t, lapsed.holdId))).toEqual(same(holdOf(t, control.holdId)));
    expect(holdOf(t, lapsed.holdId)).toMatchObject({
      status: "released",
      amountCents: 0,
      pointsReturned: 2,
    });
    expect(releasedEvents(t, lapsed.holdId).map((e) => e.data)).toEqual([
      expect.objectContaining({ holdId: lapsed.holdId, amountCents: 4882 }),
    ]);
    // Points back as a whole release gives them (D-159): all of them.
    expect(await t.h.pointsOf(USER)).toEqual({ available: 5, arriving: 0 });
    // A card hold posts nothing until the charge, released or not.
    expect(t.db.state.posts).toEqual([]);
    // Nothing lost, but the order outlived its authorisation: a warning for ops, the hold id only.
    expect(
      parsed(t)
        .filter((l) => l["code"] === "release_after_lapse")
        .map((l) => [l["level"], l["holdId"], Object.keys(l).length]),
    ).toEqual([["warn", lapsed.holdId, 7]]);

    // The retry under the same key: the same answer, nothing again, Stripe not asked again.
    const calls = t.stripe.calls.length;
    expect(await t.h.release({ holdId: lapsed.holdId, idempotencyKey: k }, meta())).toEqual(answer);
    expect(t.stripe.calls.length).toBe(calls);
    expect(releasedEvents(t, lapsed.holdId)).toHaveLength(1);
    expect(await t.h.pointsOf(USER)).toEqual({ available: 5, arriving: 0 });
    // Another key: the hold is released, as after any release.
    await expect(
      t.h.release({ holdId: lapsed.holdId, idempotencyKey: key() }, meta()),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("a booking's PIN hold charged off-session after its lapse, the charge's write lost: a release under a new key stays CONFLICT and records nothing; the capture's retry records the one charge (D-089 item 3)", async () => {
    const t = harness();
    withCard(t);
    const { holdId } = await placeHold(t, { refType: "booking", amountCents: 8000 });
    t.stripe.lapse(piOf(t, holdId));
    // The off-session charge succeeds at Stripe, and the write that would record it fails.
    const create = t.deps.stripe.createPaymentIntent.bind(t.deps.stripe);
    t.deps.stripe.createPaymentIntent = async (input) => {
      const out = await create(input);
      if (input.offSession) t.db.failNextTx();
      return out;
    };
    const k = key();
    await expect(
      t.h.capture({ holdId, splits: TRADES, idempotencyKey: k }, meta()),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    t.deps.stripe.createPaymentIntent = create;
    const charged = () => [...t.stripe.intents.values()].filter((p) => p.offSession);
    expect(charged()).toEqual([expect.objectContaining({ status: "succeeded", amount: 7283 })]);

    // The customer was charged: the original authorisation reads `canceled`, yet no release.
    await expect(t.h.release({ holdId, idempotencyKey: key() }, meta())).rejects.toMatchObject({
      code: "CONFLICT",
    });
    expect(holdOf(t, holdId)).toMatchObject({ status: "held", amountCents: 8000 });
    expect(releasedEvents(t, holdId)).toEqual([]);
    expect(parsed(t).filter((l) => String(l["code"]).startsWith("release_after"))).toEqual([]);

    // The capture's retry finds Stripe's same charge under its key: recorded, charged once.
    expect(await t.h.capture({ holdId, splits: TRADES, idempotencyKey: k }, meta())).toEqual({
      holdId,
      capturedCents: 7283,
    });
    expect(charged()).toHaveLength(1);
    expect(holdOf(t, holdId).status).toBe("captured");
  });

  it("a PaymentIntent cancelled for another reason (our own earlier cancel whose write was lost): released all the same, told at info under its own code", async () => {
    const t = harness();
    withCard(t);
    const { holdId } = await placeHold(t);
    const pi = t.stripe.intents.get(piOf(t, holdId));
    if (pi === undefined) throw new Error("no intent");
    Object.assign(pi, { status: "canceled" });
    expect(await t.h.release({ holdId, idempotencyKey: key() }, meta())).toEqual({
      holdId,
      releasedCents: 5182,
    });
    expect(holdOf(t, holdId).status).toBe("released");
    expect(
      parsed(t)
        .filter((l) => String(l["code"]).startsWith("release_after"))
        .map((l) => [l["code"], l["level"], l["holdId"]]),
    ).toEqual([["release_after_cancel", "info", holdId]]);
  });

  it("a link authorisation Stripe let lapse: released, once, nothing posted", async () => {
    const t = harness();
    const row = await linkAuthHold(t);
    t.stripe.lapse(row.stripePaymentIntentId ?? "");
    const k = key();
    const answer = await t.h.release({ holdId: row.id, idempotencyKey: k }, meta());
    expect(answer).toEqual({ holdId: row.id, releasedCents: 2000 });
    expect(holdOf(t, row.id)).toMatchObject({ status: "released", amountCents: 0 });
    expect(releasedEvents(t, row.id)).toHaveLength(1);
    expect(t.db.state.posts).toEqual([]);
    expect(await t.h.release({ holdId: row.id, idempotencyKey: k }, meta())).toEqual(answer);
    expect(releasedEvents(t, row.id)).toHaveLength(1);
  });

  it("a cancel Stripe refuses for any other reason keeps today's answer: captured outside the wallet or still authorised is CONFLICT, Stripe down is UNAVAILABLE; nothing recorded", async () => {
    const t = harness();
    withCard(t);
    // Captured at Stripe outside the wallet: Stripe refuses the cancel and the read says so.
    const captured = await placeHold(t);
    const pi = t.stripe.intents.get(piOf(t, captured.holdId));
    if (pi === undefined) throw new Error("no intent");
    Object.assign(pi, { status: "succeeded", captured: 5182 });
    await expect(
      t.h.release({ holdId: captured.holdId, idempotencyKey: key() }, meta()),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    // Refused while Stripe still shows it authorised.
    const live = await placeHold(t);
    t.stripe.failNext("cancelPaymentIntent", "invalid", "payment_intent_unexpected_state");
    await expect(
      t.h.release({ holdId: live.holdId, idempotencyKey: key() }, meta()),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    // Stripe down: the outcome is unknown.
    t.stripe.failNext("cancelPaymentIntent", "unavailable");
    await expect(
      t.h.release({ holdId: live.holdId, idempotencyKey: key() }, meta()),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    // Refused, and the read that would tell why fails: nothing is pretended.
    t.stripe.lapse(piOf(t, live.holdId));
    t.stripe.failNext("getPaymentIntent", "unavailable");
    await expect(
      t.h.release({ holdId: live.holdId, idempotencyKey: key() }, meta()),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(holdOf(t, captured.holdId).status).toBe("held");
    expect(holdOf(t, live.holdId).status).toBe("held");
    expect(t.db.eventsOf("hold.released")).toEqual([]);
  });
});

describe("a refund before the charge of a link authorisation that lapsed is recorded as the void it is (D-152 amendment)", () => {
  /** order-booking's system refund of everything left (a link-paid order ended, D-165). */
  const giveBack = (refId: string, amountCents: number, idempotencyKey = key()) => ({
    refType: "order" as const,
    refId,
    amountCents,
    reasonKind: "auto_cancelled",
    reason: "not ready in time",
    idempotencyKey,
  });

  it("recorded exactly as a void Stripe accepted (the hold released, one refund and refund.issued, nothing posted or refunded at Stripe); the same key answers the same", async () => {
    const t = harness();
    const lapsedHold = await linkAuthHold(t);
    const control = await linkAuthHold(t);
    t.stripe.lapse(lapsedHold.stripePaymentIntentId ?? "");
    const k = key();
    const answer = await t.h.refund(giveBack(lapsedHold.refId, 2000, k), meta());
    expect(answer).toMatchObject({ refundedCents: 2000, destination: "card" });
    await t.h.refund(giveBack(control.refId, 2000), meta());

    const same = (h: HoldRow) => ({ ...h, id: "", refId: "", stripePaymentIntentId: "" });
    expect(same(holdOf(t, lapsedHold.id))).toEqual(same(holdOf(t, control.id)));
    expect(holdOf(t, lapsedHold.id)).toMatchObject({ status: "released", amountCents: 0 });
    const refundRow = (refId: string) =>
      t.db.state.refunds
        .filter((r) => r.refId === refId)
        .map((r) => ({ ...r, id: "", refId: "", holdId: "", createdAt: new Date(0) }));
    expect(refundRow(lapsedHold.refId)).toEqual(refundRow(control.refId));
    expect(refundRow(lapsedHold.refId)).toHaveLength(1);
    const issued = (refId: string) =>
      t.db.eventsOf("refund.issued").filter((e) => (e.data as { refId: string }).refId === refId);
    expect(issued(lapsedHold.refId)).toHaveLength(1);
    expect(t.db.state.posts).toEqual([]);
    expect(t.stripe.refunds).toEqual([]);
    expect(
      parsed(t)
        .filter((l) => l["code"] === "release_after_lapse")
        .map((l) => [l["level"], l["holdId"]]),
    ).toEqual([["warn", lapsedHold.id]]);

    const calls = t.stripe.calls.length;
    expect(await t.h.refund(giveBack(lapsedHold.refId, 2000, k), meta())).toEqual(answer);
    expect(t.stripe.calls.length).toBe(calls);
    expect(issued(lapsedHold.refId)).toHaveLength(1);
  });

  it("never for a booking's PIN hold, which can still be charged off-session after its lapse (D-089 item 3): UNAVAILABLE as before, nothing recorded", async () => {
    const t = harness();
    withCard(t);
    const { holdId, refId } = await placeHold(t, { refType: "booking", amountCents: 8000 });
    t.stripe.lapse(piOf(t, holdId));
    await expect(
      t.h.refund({ ...giveBack(refId, 8000), refType: "booking" }, meta()),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(holdOf(t, holdId).status).toBe("held");
    expect(t.db.state.refunds).toEqual([]);
    expect(t.db.eventsOf("refund.issued")).toEqual([]);
  });

  it("a cancel refused while Stripe still shows the link authorised stays UNAVAILABLE, nothing recorded", async () => {
    const t = harness();
    const row = await linkAuthHold(t);
    t.stripe.failNext("cancelPaymentIntent", "invalid", "payment_intent_unexpected_state");
    await expect(t.h.refund(giveBack(row.refId, 2000), meta())).rejects.toMatchObject({
      code: "UNAVAILABLE",
    });
    expect(holdOf(t, row.id).status).toBe("held");
    expect(t.db.state.refunds).toEqual([]);
  });
});

describe("a capture after the authorisation lapsed stays refused, and ops are told", () => {
  it("CONFLICT for a PIN hold on an order and for a link authorisation, logged at error with the hold id only; nothing charged or posted", async () => {
    const t = harness();
    withCard(t);
    const order = await placeHold(t);
    // The order's total (splits(): 5182), authorised on our pay page.
    const link = await linkAuthHold(t, { heldCents: 5182, amountCents: 5182 });
    t.stripe.lapse(piOf(t, order.holdId));
    t.stripe.lapse(link.stripePaymentIntentId ?? "");
    for (const holdId of [order.holdId, link.id]) {
      await expect(
        t.h.capture({ holdId, splits: splits(), idempotencyKey: key() }, meta()),
      ).rejects.toMatchObject({ code: "CONFLICT" });
    }
    const told = parsed(t).filter((l) => l["code"] === "capture_after_lapse");
    expect(told.map((l) => l["holdId"])).toEqual([order.holdId, link.id]);
    for (const line of told) {
      expect(line["level"]).toBe("error");
      expect(Object.keys(line).sort()).toEqual([
        "code",
        "correlationId",
        "holdId",
        "level",
        "message",
        "service",
        "time",
      ]);
    }
    expect(t.db.state.posts).toEqual([]);
    expect([...t.stripe.intents.values()].filter((p) => p.offSession)).toEqual([]);
    expect(holdOf(t, order.holdId).status).toBe("held");
  });

  it("a PaymentIntent cancelled for another reason (a release racing the capture) is refused without the lapse line", async () => {
    const t = harness();
    withCard(t);
    const { holdId } = await placeHold(t);
    const pi = t.stripe.intents.get(piOf(t, holdId));
    if (pi === undefined) throw new Error("no intent");
    Object.assign(pi, { status: "canceled" });
    await expect(
      t.h.capture({ holdId, splits: splits(), idempotencyKey: key() }, meta()),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(parsed(t).filter((l) => l["code"] === "capture_after_lapse")).toEqual([]);
  });
});
