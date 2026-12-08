import { describe, expect, it } from "vitest";

import { SYSTEM } from "../src/deps";
import { uuidv7 } from "../src/lib/ids";
import { LAPSE_ALERT_PAGE } from "../src/lapse";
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
const run = (t: Harness) => t.h.alertLapsingHolds(uuidv7());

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
