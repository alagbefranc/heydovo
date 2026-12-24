import { walletPaymentsEvents } from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import { settle } from "../src/settle";
import type { Tx } from "../src/store";
import { settleBooking } from "../src/bookings";
import { uuidv7 } from "../src/lib/ids";
import {
  bookingDraft,
  confirmed,
  draft,
  key,
  meta,
  MINUTE,
  must,
  preparing,
  setup,
  staff,
  USER,
} from "./helpers";
import type { T } from "./helpers";

/**
 * A money step that cannot be taken (the owner, 2026-12-24): tried again quickly, then every ten
 * minutes; staff told once when it has waited an hour, and at once when it is refused for good; one
 * record per sweep whatever the number of orders, and each step counted in one record only.
 */

const SWEEP = "00000000-0000-7000-8000-000000000099";

/** The minute's cron, `minutes` times. */
async function sweeps(t: T, minutes: number) {
  for (let i = 0; i < minutes; i++) {
    t.advance(MINUTE);
    await t.h.runDue(SWEEP);
  }
}

/** Cancelled by the customer before the store accepted: its hold is to be released. */
async function cancelled(t: T) {
  const d = await confirmed(t);
  await t.h.cancel(
    {
      refId: d.draftId,
      by: "user",
      reason: "changed my mind",
      confirm: true,
      idempotencyKey: key(),
    },
    meta(),
  );
  return d;
}

/** The same order again and again, under ids of its own: `n` more orders stuck as it is. */
function copies(t: T, orderId: string, n: number) {
  const row = t.order(orderId);
  for (let i = 0; i < n; i++) {
    const copy = structuredClone(row);
    copy.id = uuidv7(t.now());
    copy.settlements = copy.settlements.map((s) => ({
      ...s,
      key: s.key.replace(row.id, copy.id),
    }));
    t.memory.state.orders.push(copy);
  }
}

/** Every write of an order fails, as when the database goes away between two of them. */
function ordersCannotBeSaved(t: T): () => void {
  const real = t.deps.store.tx.bind(t.deps.store);
  t.deps.store.tx = (actor, work, access) =>
    real(
      actor,
      (tx: Tx) => work({ ...tx, saveOrder: () => Promise.reject(new Error("no database")) }),
      access,
    );
  return () => {
    t.deps.store.tx = real;
  };
}

const releases = (t: T) => t.calls(t.fakes.wallet, "release");
const kinds = (t: T) => t.alerts.map((a) => a.record["kind"]);

describe("a money step that cannot be taken is tried again (§12, §20)", () => {
  it("at each sweep for ten minutes, then every ten, always under its own key", async () => {
    const t = setup();
    t.control.fails.release = "UNAVAILABLE";
    const d = await cancelled(t);
    const tried: number[] = [];
    let before = releases(t).length;
    for (let minute = 1; minute <= 60; minute++) {
      await sweeps(t, 1);
      if (releases(t).length > before) tried.push(minute);
      before = releases(t).length;
    }
    expect(tried).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 20, 30, 40, 50, 60]);
    expect(new Set(releases(t).map((r) => JSON.stringify(r))).size).toBe(1);
    expect(releases(t)[0]).toMatchObject({ idempotencyKey: `${d.draftId}:cancel` });
  });

  it("is taken within ten minutes of the outage's end, once", async () => {
    const t = setup();
    t.control.fails.release = "UNAVAILABLE";
    const d = await cancelled(t);
    await sweeps(t, 41);
    delete t.control.fails.release;
    const before = releases(t).length;
    await sweeps(t, 10);
    expect(releases(t)).toHaveLength(before + 1);
    expect(t.order(d.draftId).settlements.every((s) => s.done === true)).toBe(true);
    await sweeps(t, 30);
    expect(releases(t)).toHaveLength(before + 1);
  });

  it("someone's action on the order tries at once, whatever the sweep is waiting for", async () => {
    const t = setup();
    t.control.fails.release = "UNAVAILABLE";
    const d = await cancelled(t);
    await sweeps(t, 12);
    delete t.control.fails.release;
    await settle(t.deps, d.draftId, SWEEP);
    expect(t.order(d.draftId).settlements.every((s) => s.done === true)).toBe(true);
  });

  it("a step behind it follows at once when it is taken: it does not wait ten minutes more", async () => {
    const t = setup();
    t.control.fails.release = "UNAVAILABLE";
    const d = await preparing(t);
    await t.h.cancel(
      { refId: d.draftId, by: "staff", reason: "called", confirm: true, idempotencyKey: key() },
      meta(),
    );
    expect(t.order(d.draftId).settlements.map((s) => s.kind)).toEqual(["release", "capture"]);
    await sweeps(t, 15);
    expect(t.calls(t.fakes.wallet, "capture")).toEqual([]);
    delete t.control.fails.release;
    await sweeps(t, 5);
    expect(t.calls(t.fakes.wallet, "capture")).toHaveLength(1);
    expect(t.order(d.draftId).settlements.every((s) => s.done === true)).toBe(true);
  });

  it("a booking's refund the same way", async () => {
    const t = setup();
    const id = await cancelledBooking(t);
    const refunds = () => t.calls(t.fakes.wallet, "refund");
    const tried: number[] = [];
    let before = refunds().length;
    for (let minute = 1; minute <= 30; minute++) {
      await sweeps(t, 1);
      if (refunds().length > before) tried.push(minute);
      before = refunds().length;
    }
    expect(tried).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 20, 30]);
    delete t.control.fails.refund;
    await settleBooking(t.deps, id, SWEEP);
    expect(must(t.memory.state.bookings[0]).settlements.every((s) => s.done === true)).toBe(true);
  });

  it("the sweep and someone's action at the same moment: taken once under one key, and nobody told", async () => {
    const t = setup();
    t.control.fails.release = "UNAVAILABLE";
    const d = await cancelled(t);
    await sweeps(t, 9);
    delete t.control.fails.release;
    // One of the two calls still meets the outage, and writes its failure after the other's success.
    t.fakes.wallet.failNext("release", { code: "UNAVAILABLE" });
    t.advance(MINUTE);
    await Promise.all([t.h.runDue(SWEEP), settle(t.deps, d.draftId, SWEEP)]);
    const step = must(t.order(d.draftId).settlements[0]);
    expect(step.done).toBe(true);
    expect(new Set(releases(t).map((r) => r["idempotencyKey"])).size).toBe(1);
    const before = releases(t).length;
    await sweeps(t, 90);
    expect(releases(t)).toHaveLength(before);
    expect(t.alerts).toEqual([]);
  });
});

/** A paid booking cancelled by staff with the wallet's refund down. */
async function cancelledBooking(t: T): Promise<string> {
  t.control.card = undefined;
  const d = await bookingDraft(t);
  await t.h.requestBookingConfirmation(
    { draftId: d.draftId, summaryHash: d.summaryHash, idempotencyKey: key() },
    meta(),
  );
  await t.deliver(walletPaymentsEvents["hold.created"], {
    userId: USER,
    holdId: uuidv7(t.now()),
    refType: "booking",
    refId: d.draftId,
    amountCents: d.totals.totalCents,
  });
  t.control.fails.refund = "UNAVAILABLE";
  await t.h.cancel(
    { refId: d.draftId, by: "staff", reason: "pro is ill", confirm: true, idempotencyKey: key() },
    meta(),
  );
  return d.draftId;
}

describe("staff are told of a step stuck for an hour (settlement_stuck)", () => {
  it("not at 59 minutes; once at 61; never again while it goes on being tried", async () => {
    const t = setup();
    t.control.fails.release = "UNAVAILABLE";
    const d = await cancelled(t);
    await sweeps(t, 59);
    expect(t.alerts).toEqual([]);
    await sweeps(t, 2);
    expect(t.alerts).toHaveLength(1);
    const alert = must(t.alerts[0]);
    expect(alert.key).toMatch(
      /^alert:order-booking-service:[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(alert.ttl).toBe(30 * 86_400);
    // Exactly these fields: no name, phone, address, amount or text.
    expect(alert.record).toEqual({
      source: "order-booking-service",
      kind: "settlement_stuck",
      count: 1,
      refType: "order",
      refId: d.draftId,
      step: "release",
      at: new Date(t.now()).toISOString(),
    });
    const before = releases(t).length;
    await sweeps(t, 180);
    expect(t.alerts).toHaveLength(1);
    expect(releases(t).length).toBeGreaterThan(before);
  });

  it("a step taken before its hour is never told", async () => {
    const t = setup();
    t.control.fails.release = "UNAVAILABLE";
    await cancelled(t);
    await sweeps(t, 55);
    delete t.control.fails.release;
    await sweeps(t, 65);
    expect(t.alerts).toEqual([]);
  });

  it("300 stuck orders: one record, the oldest one's id, and each counted once", async () => {
    const t = setup();
    t.control.fails.release = "UNAVAILABLE";
    const first = await cancelled(t);
    await sweeps(t, 58);
    const step = must(t.order(first.draftId).settlements[0]);
    copies(t, first.draftId, 299);
    // The first of them is the oldest: held back a minute before the others.
    step.since = new Date(Date.parse(must(step.since)) - MINUTE).toISOString();
    await sweeps(t, 1);
    expect(t.alerts).toEqual([]);
    await sweeps(t, 2);
    expect(kinds(t)).toEqual(["settlement_stuck"]);
    expect(must(t.alerts[0]).record).toMatchObject({ count: 300, refId: first.draftId });
    await sweeps(t, 1);
    expect(t.alerts).toHaveLength(1);
    expect(t.memory.state.orders.filter((o) => must(o.settlements[0]).told !== true)).toHaveLength(
      0,
    );
  }, 60_000);

  it("another step stuck within the hour waits for the next record, which counts only it", async () => {
    const t = setup();
    t.control.fails.release = "UNAVAILABLE";
    await cancelled(t);
    await sweeps(t, 20);
    const second = await cancelled(t);
    await sweeps(t, 41);
    expect(t.alerts).toHaveLength(1);
    await sweeps(t, 58);
    expect(t.alerts).toHaveLength(1);
    await sweeps(t, 3);
    expect(t.alerts).toHaveLength(2);
    expect(must(t.alerts[1]).record).toMatchObject({ count: 1, refId: second.draftId });
    await sweeps(t, 120);
    expect(t.alerts).toHaveLength(2);
  });

  it("KV refuses the write: tried again at the next sweep, nothing marked told meanwhile", async () => {
    const t = setup();
    t.control.fails.release = "UNAVAILABLE";
    const d = await cancelled(t);
    t.control.kvFails = true;
    await sweeps(t, 63);
    expect(t.alerts).toEqual([]);
    expect(must(t.order(d.draftId).settlements[0]).told).toBeUndefined();
    expect(t.lines.some((l) => l.includes("alert_write_failed"))).toBe(true);
    t.control.kvFails = false;
    await sweeps(t, 1);
    expect(t.alerts).toHaveLength(1);
    await sweeps(t, 120);
    expect(t.alerts).toHaveLength(1);
  });

  it("the mark cannot be saved: at most one record an hour, never one a minute", async () => {
    const t = setup();
    t.control.fails.release = "UNAVAILABLE";
    await cancelled(t);
    await sweeps(t, 60);
    const restore = ordersCannotBeSaved(t);
    await sweeps(t, 50);
    expect(t.alerts).toHaveLength(1);
    restore();
    await sweeps(t, 180);
    expect(t.alerts).toHaveLength(2);
  });

  it("two sweeps at the same moment write one record", async () => {
    const t = setup();
    t.control.fails.release = "UNAVAILABLE";
    await cancelled(t);
    await sweeps(t, 60);
    t.advance(MINUTE);
    await Promise.all([t.h.runDue(SWEEP), t.h.runDue(SWEEP)]);
    expect(t.alerts).toHaveLength(1);
  });

  it("a step behind a stuck one is not counted until it has its own hour, and is then told too", async () => {
    const t = setup();
    t.control.fails.release = "UNAVAILABLE";
    const d = await preparing(t);
    await t.h.cancel(
      { refId: d.draftId, by: "staff", reason: "called", confirm: true, idempotencyKey: key() },
      meta(),
    );
    await sweeps(t, 75);
    expect(t.alerts.map((a) => a.record)).toMatchObject([{ step: "release", count: 1 }]);
    // The release goes through; now the store's pay is what fails.
    t.control.fails.capture = "UNAVAILABLE";
    delete t.control.fails.release;
    await sweeps(t, 5);
    const step = () => must(t.order(d.draftId).settlements.find((s) => s.kind === "capture"));
    expect(step().told).toBeUndefined();
    const failed = t.calls(t.fakes.wallet, "capture").length;
    expect(failed).toBeGreaterThan(0);
    // Its own first try failed a moment ago: quick tries, and nobody told of a blip.
    await sweeps(t, 5);
    expect(t.calls(t.fakes.wallet, "capture").length).toBeGreaterThanOrEqual(failed + 4);
    await sweeps(t, 45);
    expect(t.alerts).toHaveLength(1);
    await sweeps(t, 20);
    expect(t.alerts).toHaveLength(2);
    expect(must(t.alerts[1]).record).toMatchObject({
      kind: "settlement_stuck",
      step: "capture",
      count: 1,
      refId: d.draftId,
    });
    await sweeps(t, 180);
    expect(t.alerts).toHaveLength(2);
  });

  it("the one being tried is counted, one record for both orders and bookings", async () => {
    const t = setup();
    t.control.fails.release = "UNAVAILABLE";
    t.control.fails.refund = "UNAVAILABLE";
    const bookingId = await cancelledBooking(t);
    t.advance(1_000);
    t.control.vendorKind = "product";
    t.control.card = { cardId: uuidv7(), brand: "visa", last4: "4242" };
    const d = await preparing(t);
    await t.h.cancel(
      { refId: d.draftId, by: "staff", reason: "called", confirm: true, idempotencyKey: key() },
      meta(),
    );
    expect(t.order(d.draftId).settlements.map((s) => s.kind)).toEqual(["release", "capture"]);
    await sweeps(t, 63);
    expect(t.alerts.map((a) => a.record)).toEqual([
      {
        source: "order-booking-service",
        kind: "settlement_stuck",
        // The refund, and the release: the charge behind it has not been tried.
        count: 2,
        refType: "booking",
        refId: bookingId,
        step: "refund",
        at: must(t.alerts[0]).record["at"],
      },
    ]);
  });

  it("a charge whose hold the wallet never reported is one too", async () => {
    const t = setup();
    t.control.card = undefined;
    const d = await draft(t, { fulfilment: "pickup" });
    await t.h.requestConfirmation(
      { draftId: d.draftId, summaryHash: d.summaryHash, idempotencyKey: key() },
      meta(),
    );
    await t.deliver(walletPaymentsEvents["payment.succeeded"], {
      userId: USER,
      refType: "order",
      refId: d.draftId,
      amountCents: d.totals.totalCents,
      method: "link",
    });
    await t.h.accept({ ref: d.ref, actor: staff(), idempotencyKey: key() }, meta());
    await t.h.markReady({ ref: d.ref, actor: staff(), idempotencyKey: key() }, meta());
    const { pickupCode } = must(t.events("order.ready").at(-1)).data as { pickupCode: string };
    await t.h.verifyPickupCode(
      { ref: d.ref, pickupCode, actor: staff(), idempotencyKey: key() },
      meta(),
    );
    expect(t.order(d.draftId).status).toBe("COMPLETED");
    await sweeps(t, 62);
    expect(t.calls(t.fakes.wallet, "capture")).toEqual([]);
    expect(must(t.alerts[0]).record).toMatchObject({ kind: "settlement_stuck", step: "capture" });
  });
});

describe("staff are told at once of a step refused for good (settlement_refused)", () => {
  it("one record at the next sweep; the step is never asked again", async () => {
    const t = setup();
    t.control.fails.release = "CONFLICT";
    const d = await cancelled(t);
    expect(releases(t)).toHaveLength(1);
    const step = () => must(t.order(d.draftId).settlements[0]);
    expect(step()).toMatchObject({ refused: true });
    expect(step().done).toBeUndefined();
    await sweeps(t, 1);
    expect(t.alerts.map((a) => a.record)).toEqual([
      {
        source: "order-booking-service",
        kind: "settlement_refused",
        count: 1,
        refType: "order",
        refId: d.draftId,
        step: "release",
        at: new Date(t.now()).toISOString(),
      },
    ]);
    expect(step()).toMatchObject({ refused: true, done: true });
    await sweeps(t, 90);
    expect(releases(t)).toHaveLength(1);
    expect(t.alerts).toHaveLength(1);
  });

  it("another one minutes later is told within ten minutes, not after an hour", async () => {
    const t = setup();
    t.control.fails.release = "CONFLICT";
    await cancelled(t);
    await sweeps(t, 1);
    const second = await cancelled(t);
    await sweeps(t, 8);
    expect(t.alerts).toHaveLength(1);
    await sweeps(t, 3);
    expect(t.alerts).toHaveLength(2);
    expect(must(t.alerts[1]).record).toMatchObject({ count: 1, refId: second.draftId });
  });

  it("a fault that refuses every step: a record every ten minutes with all of them, never one a minute", async () => {
    const t = setup();
    t.control.fails.release = "CONFLICT";
    for (let minute = 0; minute < 40; minute++) {
      await cancelled(t);
      await sweeps(t, 1);
    }
    await sweeps(t, 11);
    expect(t.alerts.length).toBeLessThanOrEqual(6);
    const counted = t.alerts.map((a) => a.record["count"] as number);
    expect(counted.reduce((a, b) => a + b, 0)).toBe(40);
  });

  it("KV refuses the write: still untold, so told at the next sweep; never asked of the wallet again", async () => {
    const t = setup();
    t.control.fails.release = "CONFLICT";
    await cancelled(t);
    t.control.kvFails = true;
    await sweeps(t, 5);
    expect(releases(t)).toHaveLength(1);
    t.control.kvFails = false;
    await sweeps(t, 1);
    expect(kinds(t)).toEqual(["settlement_refused"]);
  });

  it("the mark cannot be saved: at most one record an hour", async () => {
    const t = setup();
    t.control.fails.release = "CONFLICT";
    await cancelled(t);
    const restore = ordersCannotBeSaved(t);
    await sweeps(t, 50);
    expect(t.alerts).toHaveLength(1);
    restore();
    await sweeps(t, 60);
    expect(t.alerts).toHaveLength(2);
    await sweeps(t, 60);
    expect(t.alerts).toHaveLength(2);
  });

  it("the steps behind it are still taken, and it holds up none of them", async () => {
    const t = setup();
    const d = await preparing(t);
    t.control.fails.release = "CONFLICT";
    await t.h.cancel(
      { refId: d.draftId, by: "staff", reason: "called", confirm: true, idempotencyKey: key() },
      meta(),
    );
    expect(t.order(d.draftId).settlements).toMatchObject([
      { kind: "release", refused: true },
      { kind: "capture", done: true },
    ]);
  });

  it("a booking's refund; and one that had been stuck is told as refused when that is its answer", async () => {
    const t = setup();
    const id = await cancelledBooking(t);
    await sweeps(t, 62);
    expect(kinds(t)).toEqual(["settlement_stuck"]);
    t.control.fails.refund = "REFUND_EXCEEDS_PAID";
    await sweeps(t, 11);
    expect(kinds(t)).toEqual(["settlement_stuck", "settlement_refused"]);
    expect(must(t.alerts[1]).record).toMatchObject({
      refType: "booking",
      refId: id,
      step: "refund",
      count: 1,
    });
  });

  it("the other call's success for the same step stands over a refusal", async () => {
    const t = setup();
    t.control.fails.release = "UNAVAILABLE";
    const d = await cancelled(t);
    delete t.control.fails.release;
    t.fakes.wallet.failNext("release", { code: "CONFLICT" });
    await Promise.all([settle(t.deps, d.draftId, SWEEP), settle(t.deps, d.draftId, SWEEP)]);
    const step = must(t.order(d.draftId).settlements[0]);
    expect(step.done).toBe(true);
    expect(step.refused).toBeUndefined();
    await sweeps(t, 2);
    expect(t.alerts).toEqual([]);
  });

  it("a step refused before staff were told of refusals (done already) is left alone", async () => {
    const t = setup();
    const d = await cancelled(t);
    must(t.order(d.draftId).settlements[0]).refused = true;
    await sweeps(t, 2);
    expect(t.alerts).toEqual([]);
  });
});

describe("what the records never say", () => {
  it("no amount, name, phone, address or message, in the record or its key", async () => {
    const t = setup();
    t.control.fails.release = "UNAVAILABLE";
    await cancelled(t);
    t.control.fails.release = "CONFLICT";
    await cancelled(t);
    await sweeps(t, 62);
    expect(t.alerts.length).toBeGreaterThan(0);
    // Without the ids: a random one can hold any three digits.
    const said = JSON.stringify(t.alerts).replaceAll(
      /[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g,
      "id",
    );
    for (const secret of ["3197", "Ada", "555", "Portage", "Main St", "Mama", "changed my mind"]) {
      expect(said).not.toContain(secret);
    }
  });
});
