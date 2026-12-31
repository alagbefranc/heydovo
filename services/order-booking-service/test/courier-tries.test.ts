import { authSecurityEvents } from "@heydovo/contracts";
import { fakeError } from "@heydovo/sdk/testing";
import { describe, expect, it } from "vitest";

import { bookCourier } from "../src/courier";
import {
  APPROVAL,
  confirmed,
  key,
  meta,
  MINUTE,
  must,
  preparing,
  ready,
  setup,
  staff,
  USER,
} from "./helpers";
import type { T } from "./helpers";

/**
 * A courier Uber refuses (the owner, 2026-12-24): the tries spaced out, staff told once after five
 * refusals. An outage or a lost answer is not a refusal, and one order never has two couriers.
 */

const SWEEP = "00000000-0000-7000-8000-000000000099";

async function sweeps(t: T, minutes: number) {
  for (let i = 0; i < minutes; i++) {
    t.advance(MINUTE);
    await t.h.runDue(SWEEP);
  }
}

const books = (t: T) => t.calls(t.fakes.delivery, "book");
const quotes = (t: T) => t.calls(t.fakes.delivery, "quote");
const coded = (t: T, code: string) =>
  t.lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l["code"] === code);

/** The minutes, counted from now, at which the sweep asked for the courier. */
async function triedAt(t: T, minutes: number, calls = books): Promise<number[]> {
  const at: number[] = [];
  for (let minute = 1; minute <= minutes; minute++) {
    const before = calls(t).length;
    await sweeps(t, 1);
    if (calls(t).length > before) at.push(minute);
  }
  return at;
}

const markReady = (t: T, ref: string) =>
  t.h.markReady({ ref, actor: staff(), idempotencyKey: key() }, meta());

/** Uber says yes again, once the refused quote has run out (15 minutes): a fresh one is booked. */
const uberSaysYes = (t: T) => {
  delete t.control.fails.book;
  t.fakes.delivery.failNext("book", { code: "QUOTE_EXPIRED" });
};

type Call = (input: unknown, meta: unknown) => Promise<unknown>;
/** Puts `answer` in the place of delivery-service's `book`; the function given back undoes it. */
function replaceBook(
  t: T,
  answer: (input: unknown, meta: unknown, real: Call) => Promise<unknown>,
): () => void {
  const stub = t.fakes.delivery.stub as unknown as Record<string, Call>;
  const real = must(stub["book"]);
  stub["book"] = (input, m) => answer(input, m, real);
  return () => {
    stub["book"] = real;
  };
}

const cancelByStaff = (t: T, refId: string) =>
  t.h.cancel(
    { refId, by: "staff", reason: "no courier", confirm: true, idempotencyKey: key() },
    meta(),
  );

describe("staff's cancel because no courier can be had (D-241), NO_COURIER_OFFER_ENABLED off", () => {
  it("is UNAVAILABLE and changes nothing, never an ordinary cancel that keeps money from the customer", async () => {
    const t = setup();
    t.control.fails.book = "NO_COVERAGE";
    const d = await ready(t);
    for (const confirm of [false, true]) {
      await expect(
        t.h.cancel(
          {
            refId: d.draftId,
            by: "staff",
            reason: "no courier",
            cause: "no_courier",
            confirm,
            idempotencyKey: key(),
          },
          meta(),
        ),
        `confirm ${String(confirm)}`,
      ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    }
    expect(t.order(d.draftId).status).toBe("READY");
    expect(t.calls(t.fakes.wallet, "release")).toHaveLength(0);
    expect(t.calls(t.fakes.wallet, "compensateVendor")).toHaveLength(0);
  });
});

describe("a courier Uber refuses", () => {
  it("is asked for less and less often, once per try, and staff are told after five refusals", async () => {
    const t = setup();
    t.control.fails.book = "NO_COVERAGE";
    const d = await ready(t);
    expect(books(t)).toHaveLength(1);
    // The fifth refusal is at the sixth minute, told at the next sweep.
    expect(await triedAt(t, 6)).toEqual([1, 2, 4, 6]);
    expect(books(t)).toHaveLength(5);
    expect(t.alerts).toEqual([]);
    await sweeps(t, 1);
    expect(t.alerts.map((a) => a.record)).toEqual([
      {
        source: "order-booking-service",
        kind: "courier_refused",
        count: 1,
        refType: "order",
        refId: d.draftId,
        at: new Date(t.now()).toISOString(),
      },
    ]);
    // Then 10, 20 and 30 minutes apart, then every hour; staff told once.
    expect(await triedAt(t, 249)).toEqual([9, 29, 59, 119, 179, 239]);
    expect(t.alerts).toHaveLength(1);
    expect(t.order(d.draftId)).toMatchObject({ status: "READY", courierPending: true });
  });

  it("COURIER_REFUSED (a detail Uber does not take, such as a phone number) is one too", async () => {
    const t = setup();
    t.control.fails.book = "COURIER_REFUSED";
    await ready(t);
    expect(await triedAt(t, 6)).toEqual([1, 2, 4, 6]);
    await sweeps(t, 1);
    expect(t.alerts.map((a) => a.record["kind"])).toEqual(["courier_refused"]);
  });

  it("a refused quote is one too (no courier covers the address)", async () => {
    const t = setup();
    const d = await preparing(t);
    t.control.fails.quote = "NO_COVERAGE";
    await markReady(t, d.ref);
    await sweeps(t, 7);
    expect(t.alerts.map((a) => a.record["kind"])).toEqual(["courier_refused"]);
    expect(books(t)).toEqual([]);
  });

  it("Uber takes it after all: booked once, nothing more asked, and nobody told late", async () => {
    const t = setup();
    t.control.fails.book = "NO_COVERAGE";
    const d = await ready(t);
    await sweeps(t, 6);
    uberSaysYes(t);
    // Someone acts on it between the fifth refusal and the sweep that would tell staff.
    await bookCourier(t.deps, d.draftId, SWEEP);
    const order = t.order(d.draftId);
    expect(order).toMatchObject({ courierPending: false });
    expect(order.deliveryId).toBeDefined();
    const before = books(t).length;
    await sweeps(t, 90);
    expect(books(t)).toHaveLength(before);
    expect(t.alerts).toEqual([]);
  });

  it("many orders at once: one record; another order's within the hour waits for the next", async () => {
    const t = setup();
    t.control.fails.book = "NO_COVERAGE";
    const first = await ready(t);
    t.advance(1_000);
    for (let i = 0; i < 9; i++) await ready(t);
    await sweeps(t, 7);
    expect(t.alerts).toHaveLength(1);
    expect(must(t.alerts[0]).record).toMatchObject({ count: 10, refId: first.draftId });
    const late = await ready(t);
    await sweeps(t, 59);
    expect(t.alerts).toHaveLength(1);
    await sweeps(t, 2);
    expect(t.alerts).toHaveLength(2);
    expect(must(t.alerts[1]).record).toMatchObject({ count: 1, refId: late.draftId });
  });

  it("KV refuses the record: written at the next sweep that can", async () => {
    const t = setup();
    t.control.fails.book = "NO_COVERAGE";
    await ready(t);
    t.control.kvFails = true;
    await sweeps(t, 8);
    t.control.kvFails = false;
    await sweeps(t, 1);
    expect(t.alerts).toHaveLength(1);
    await sweeps(t, 120);
    expect(t.alerts).toHaveLength(1);
  });

  it("refused and stuck money at once: one record of each kind in the sweep", async () => {
    const t = setup();
    t.control.fails.release = "UNAVAILABLE";
    const c = await confirmed(t);
    await t.h.cancel(
      { refId: c.draftId, by: "user", reason: "no", confirm: true, idempotencyKey: key() },
      meta(),
    );
    await sweeps(t, 54);
    t.control.fails.book = "NO_COVERAGE";
    await ready(t);
    await sweeps(t, 6);
    expect(t.alerts).toEqual([]);
    await sweeps(t, 1);
    expect(t.alerts.map((a) => a.record["kind"]).sort()).toEqual([
      "courier_refused",
      "settlement_stuck",
    ]);
  });
});

describe("an outage or a lost answer is not a refusal", () => {
  it("an outage for hours: tried every minute for ten, then every ten; no refusal told, ops' log says so each time past an hour", async () => {
    const t = setup();
    t.control.fails.book = "UNAVAILABLE";
    const d = await ready(t);
    // One request per try: the next sweep is the retry.
    expect(books(t)).toHaveLength(1);
    expect(await triedAt(t, 80)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 20, 30, 40, 50, 60, 70, 80,
    ]);
    // Not Uber's refusal, but an hour without a courier is told too, once.
    expect(t.alerts.map((a) => a.record)).toEqual([
      {
        source: "order-booking-service",
        kind: "courier_not_booked",
        count: 1,
        refType: "order",
        refId: d.draftId,
        at: must(t.alerts[0]).record["at"],
      },
    ]);
    expect(coded(t, "courier_not_booked")).toMatchObject([
      { level: "error", orderId: d.draftId },
      { level: "error", orderId: d.draftId },
      { level: "error", orderId: d.draftId },
    ]);
    delete t.control.fails.book;
    await sweeps(t, 10);
    expect(t.order(d.draftId).deliveryId).toBeDefined();
  });

  it("no courier at 59 minutes is not told; past an hour once, whatever the reason, until it is booked", async () => {
    const reasons: ((t: T) => void)[] = [
      (t) => (t.control.fails.book = "UNAVAILABLE"),
      (t) => (t.control.fails.quote = "UNAVAILABLE"),
      (t) => (t.control.fails.quote = "VALIDATION_FAILED"),
      (t) => (t.control.fails.book = "CONFLICT"),
      (t) => delete t.control.profile.firstName,
    ];
    for (const reason of reasons) {
      const t = setup();
      const d = await preparing(t);
      reason(t);
      await markReady(t, d.ref);
      await sweeps(t, 59);
      expect(t.alerts).toEqual([]);
      await sweeps(t, 2);
      expect(t.alerts.map((a) => a.record["kind"])).toEqual(["courier_not_booked"]);
      await sweeps(t, 180);
      expect(t.alerts).toHaveLength(1);
    }
  });

  it("only Uber's own no counts: a request we built wrong is not told as Uber refusing", async () => {
    for (const [method, code] of [
      ["quote", "VALIDATION_FAILED"],
      ["book", "NOT_FOUND"],
      ["book", "FORBIDDEN"],
    ] as const) {
      const t = setup();
      const d = await preparing(t);
      t.control.fails[method] = code;
      await markReady(t, d.ref);
      await sweeps(t, 40);
      expect(t.alerts).toEqual([]);
    }
  });

  it("told of five refusals: not told again of an hour without a courier", async () => {
    const t = setup();
    t.control.fails.book = "NO_COVERAGE";
    await ready(t);
    await sweeps(t, 8);
    t.control.fails.book = "UNAVAILABLE";
    await sweeps(t, 180);
    expect(t.alerts.map((a) => a.record["kind"])).toEqual(["courier_refused"]);
  });

  it("booked and then stopped before it was written down: asked about at the next sweep, whatever the wait was", async () => {
    const t = setup();
    t.control.fails.book = "NO_COVERAGE";
    const d = await ready(t);
    // The next try is 20 minutes away.
    await sweeps(t, 17);
    uberSaysYes(t);
    let booked: unknown;
    const save = t.deps.store.tx.bind(t.deps.store);
    const back = replaceBook(t, async (input, m, real) => {
      booked = await real(input, m);
      back();
      // The Worker stops here: nothing after this is saved.
      t.deps.store.tx = () => Promise.reject(new Error("stopped"));
      return booked;
    });
    await bookCourier(t.deps, d.draftId, SWEEP).catch(() => undefined);
    t.deps.store.tx = save;
    expect(t.order(d.draftId).deliveryId).toBeUndefined();
    await sweeps(t, 1);
    const { deliveryId } = booked as { deliveryId: string };
    expect(t.order(d.draftId)).toMatchObject({ deliveryId, courierPending: false });
  });

  it("in the middle of refusals it neither counts nor starts the count again", async () => {
    const t = setup();
    t.control.fails.book = "NO_COVERAGE";
    await ready(t);
    await sweeps(t, 2);
    expect(books(t)).toHaveLength(3);
    // delivery-service down for half an hour: no call reaches it.
    let unanswered = 0;
    const back = replaceBook(t, () => {
      unanswered += 1;
      return Promise.reject(fakeError("UNAVAILABLE"));
    });
    await sweeps(t, 30);
    expect(unanswered).toBeGreaterThan(5);
    expect(t.alerts).toEqual([]);
    back();
    await sweeps(t, 9);
    expect(books(t)).toHaveLength(4);
    await sweeps(t, 1);
    expect(books(t)).toHaveLength(5);
    expect(t.alerts).toEqual([]);
    await sweeps(t, 1);
    expect(t.alerts.map((a) => a.record["kind"])).toEqual(["courier_refused"]);
  });

  it("a lost answer that did book: found again under the same key, one courier, no refusal", async () => {
    const t = setup();
    let booked: unknown;
    const back = replaceBook(t, async (input, m, real) => {
      booked = await real(input, m);
      back();
      throw new Error("connection lost");
    });
    const d = await ready(t);
    expect(t.order(d.draftId)).toMatchObject({ courierPending: true });
    expect(t.order(d.draftId).deliveryId).toBeUndefined();
    await sweeps(t, 1);
    const { deliveryId } = booked as { deliveryId: string };
    expect(t.order(d.draftId)).toMatchObject({ deliveryId, courierPending: false });
    expect(new Set(books(t).map((b) => b["idempotencyKey"])).size).toBe(1);
    expect(new Set(books(t).map((b) => b["quoteId"])).size).toBe(1);
    await sweeps(t, 20);
    expect(books(t)).toHaveLength(2);
    expect(t.alerts).toEqual([]);
  });

  it("a lost answer after a long wait is asked about at the next sweep; lost again, ten minutes on", async () => {
    const t = setup();
    t.control.fails.book = "NO_COVERAGE";
    await ready(t);
    // Refused for a while: the next try is 20 minutes after the one at the 16th minute.
    await sweeps(t, 35);
    delete t.control.fails.book;
    let asked = 0;
    replaceBook(t, () => {
      asked += 1;
      return Promise.reject(new Error("connection lost"));
    });
    const at: number[] = [];
    for (let minute = 1; minute <= 32; minute++) {
      const before = asked;
      await sweeps(t, 1);
      if (asked > before) at.push(minute);
    }
    expect(at).toEqual([1, 2, 12, 22, 32]);
  });

  it("delivery-service says the order already has one (CONFLICT): never told as Uber's refusal", async () => {
    const t = setup();
    t.control.fails.book = "CONFLICT";
    await ready(t);
    await sweeps(t, 40);
    expect(t.alerts).toEqual([]);
  });

  it("no name for the courier to ask for (a profile without one): not Uber's refusal", async () => {
    const t = setup();
    const d = await preparing(t);
    delete t.control.profile.firstName;
    await markReady(t, d.ref);
    await sweeps(t, 40);
    expect(t.alerts).toEqual([]);
    expect(books(t).length).toBeLessThan(20);
  });

  it("a refusal of another service on the way (auth-security, for the extra's plan) is not Uber's", async () => {
    const t = setup();
    t.control.quotes = [800, 1500];
    const d = await preparing(t);
    for (let i = 0; i < 40; i++) {
      t.fakes.auth.failNext("getSpendAllowance", { code: "FORBIDDEN" });
    }
    await markReady(t, d.ref);
    await sweeps(t, 40);
    expect(t.order(d.draftId)).toMatchObject({ status: "READY", courierPending: true });
    expect(t.alerts).toEqual([]);
  });
});

describe("a fee above the one agreed", () => {
  it("is asked for less often too, with its error log each time", async () => {
    const t = setup();
    t.control.quotes = [800, 1500, 1500];
    const d = await ready(t);
    const asked = must(t.events("delivery.over_cap")[0]).data as { extraSummaryHash: string };
    await t.h.requestExtraConfirmation(
      {
        orderId: d.draftId,
        userId: USER,
        summaryHash: asked.extraSummaryHash,
        idempotencyKey: key(),
      },
      meta(),
    );
    t.control.quotes = [800, 1500, 1500, 1900];
    t.control.fails.book = "QUOTE_EXPIRED";
    await t.deliver(authSecurityEvents["pin.verified"], {
      userId: USER,
      linkId: "00000000-0000-7000-8000-000000000077",
      approvalId: APPROVAL,
      refType: "order",
      refId: d.draftId,
      amountCents: 200,
      summaryHash: asked.extraSummaryHash,
    });
    expect(t.order(d.draftId)).toMatchObject({ courierPending: true });
    expect(await triedAt(t, 40, quotes)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 20, 30, 40]);
    expect(t.alerts).toEqual([]);
    expect(t.lines.filter((l) => l.includes("courier above the agreed fee"))).toHaveLength(14);
    await sweeps(t, 25);
    expect(t.alerts.map((a) => a.record["kind"])).toEqual(["courier_not_booked"]);
  });
});

describe("the sweep and a person at the same moment", () => {
  it("staff cancel while the sweep's try is refused: cancelled, no try kept, none made after", async () => {
    const t = setup();
    t.control.fails.book = "NO_COVERAGE";
    const d = await ready(t);
    t.advance(MINUTE);
    await Promise.all([t.h.runDue(SWEEP), cancelByStaff(t, d.draftId)]);
    expect(t.order(d.draftId).status).toBe("CANCELLED");
    const before = books(t).length;
    await sweeps(t, 90);
    expect(books(t)).toHaveLength(before);
    expect(t.alerts).toEqual([]);
  });

  it("cancelled after five refusals and before staff are told: nothing to tell", async () => {
    const t = setup();
    t.control.fails.book = "NO_COVERAGE";
    const d = await ready(t);
    await sweeps(t, 6);
    await cancelByStaff(t, d.draftId);
    await sweeps(t, 3);
    expect(t.alerts).toEqual([]);
  });

  it("a person's try is not held back by the sweep's wait", async () => {
    const t = setup();
    t.control.fails.book = "NO_COVERAGE";
    const d = await ready(t);
    await sweeps(t, 20);
    uberSaysYes(t);
    await bookCourier(t.deps, d.draftId, SWEEP);
    expect(t.order(d.draftId).deliveryId).toBeDefined();
  });
});
