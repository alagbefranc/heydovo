import { deliveryServiceEvents } from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import { bookCourier } from "../../src/courier";
import type { Actor, Settlement } from "../../src/store";
import {
  keepingAnswers,
  key,
  meta,
  MINUTE,
  must,
  preparing,
  refusal,
  STAFF_A,
  staff,
} from "../helpers";
import { pgSetup, URL } from "./real";
import type { PgT } from "./real";

/**
 * A courier the order does not know of yet, on the real store (svc_orders_app, scripts/test-pg.sh;
 * D-239): the quote kept on the cancelled order's step, the sweep's list that keeps it until the
 * courier is found, and the row's lock between the calls and events that come at the same moment.
 * The rules themselves: test/courier-lost.test.ts.
 */
const pg = describe.skipIf(URL === undefined);
const SWEEP = "00000000-0000-7000-8000-000000000099";
const SYSTEM: Actor = { kind: "system" };

async function readyPg(t: PgT): Promise<string> {
  const d = await preparing(t);
  await t.h.markReady({ ref: d.ref, actor: staff(STAFF_A), idempotencyKey: key("ready") }, meta());
  return d.draftId;
}

const cancel = (t: PgT, refId: string) =>
  t.h.cancel(
    { refId, by: "staff", reason: "no courier", confirm: true, idempotencyKey: key() },
    meta(),
  );

const courierSteps = async (t: PgT, id: string): Promise<Settlement[]> =>
  (await t.row(id)).settlements.filter((s) => s.kind === "cancel_delivery");

/** The couriers cancelled for this order: the sweep takes every test's orders. */
const cancels = (t: PgT, id: string) =>
  t
    .calls(t.fakes.delivery, "cancel")
    .filter((c) => c["idempotencyKey"] === `${id}:cancel-delivery`);

/** This order's bookings asked for. */
const booksOf = (keys: string[], id: string) => keys.filter((k) => k.startsWith(id));

/** Whether the sweep still reads this order. */
async function listed(t: PgT, id: string): Promise<boolean> {
  const open = await t.store.tx(SYSTEM, (tx) => tx.openOrders(100_000, undefined));
  return open.some((o) => o.id === id);
}

pg("a courier the order does not know of (real database)", () => {
  it("cancelled with its answer lost and delivery-service down: the quote kept until the sweep finds and cancels that courier", async () => {
    const t = pgSetup();
    let down = true;
    const booking = keepingAnswers(t, () => {
      if (down) throw new Error("connection lost");
    });
    const id = await readyPg(t);
    const quoteId = must((await t.row(id)).bookingQuoteId);
    await cancel(t, id);
    const row = await t.row(id);
    expect(row.status).toBe("CANCELLED");
    expect(row.bookingQuoteId).toBeUndefined();
    // The customer's money did not wait for it.
    expect(row.settlements.filter((s) => s.done !== true)).toEqual([
      expect.objectContaining({ key: `${id}:cancel-delivery`, quoteId }),
    ]);
    expect(await listed(t, id)).toBe(true);

    down = false;
    t.advance(MINUTE);
    await t.h.runDue(SWEEP);
    expect(cancels(t, id)).toEqual([
      expect.objectContaining({
        deliveryId: must(booking.kept.get(`${id}:book:${quoteId}`)).deliveryId,
      }),
    ]);
    expect(new Set(booksOf(booking.keys, id)).size).toBe(1);
    expect(await courierSteps(t, id)).toMatchObject([{ done: true }]);
    expect(await listed(t, id)).toBe(false);
  });

  it("stopped just after the cancellation was saved: the sweep finds the courier and cancels it, once", async () => {
    const t = pgSetup("after");
    let asked = 0;
    const booking = keepingAnswers(t, () => {
      asked += 1;
      if (asked === 1) throw new Error("connection lost");
    });
    const id = await readyPg(t);
    t.crash.arm();
    expect((await refusal(cancel(t, id))).code).toBe("UNAVAILABLE");
    expect((await t.row(id)).status).toBe("CANCELLED");
    expect(cancels(t, id)).toEqual([]);
    await t.h.runDue(SWEEP);
    await t.h.runDue(SWEEP);
    expect(cancels(t, id)).toHaveLength(1);
    expect(new Set(booksOf(booking.keys, id)).size).toBe(1);
    expect(await courierSteps(t, id)).toMatchObject([{ done: true }]);
  });

  it("a cancellation and the sweep's own try at once: one courier, cancelled, in one step", async () => {
    const t = pgSetup();
    let asked = 0;
    const booking = keepingAnswers(t, () => {
      asked += 1;
      if (asked === 1) throw new Error("connection lost");
    });
    const id = await readyPg(t);
    await Promise.all([cancel(t, id), bookCourier(t.deps, id, SWEEP)]);
    expect((await t.row(id)).status).toBe("CANCELLED");
    expect(new Set(booksOf(booking.keys, id)).size).toBe(1);
    expect(await courierSteps(t, id)).toMatchObject([{ done: true }]);
    expect(new Set(cancels(t, id).map((c) => c["deliveryId"]))).toEqual(
      new Set([booking.courier()]),
    );
  });

  it("the courier's event before our booking's answer: its id, link and time saved, never cancelled; then cancelled with the order", async () => {
    const t = pgSetup();
    let id = "";
    let asked = 0;
    const etaAt = new Date(t.now() + 25 * MINUTE);
    const booking = keepingAnswers(t, async ({ deliveryId }) => {
      asked += 1;
      if (asked === 1) throw new Error("connection lost");
      await t.deliver(deliveryServiceEvents["delivery.assigned"], {
        deliveryId,
        orderId: id,
        provider: "uber_direct",
        trackingUrl: "https://track.example.test/courier",
        etaAt: etaAt.toISOString(),
      });
      // As the event left it, our own answer still on its way.
      expect(await t.row(id)).toMatchObject({
        status: "COURIER_ASSIGNED",
        deliveryId,
        deliveryProvider: "uber_direct",
        trackingUrl: "https://track.example.test/courier",
        etaAt,
      });
    });
    id = await readyPg(t);
    await bookCourier(t.deps, id, SWEEP);
    expect(cancels(t, id)).toEqual([]);
    expect(await t.row(id)).toMatchObject({
      status: "COURIER_ASSIGNED",
      deliveryId: booking.courier(),
      deliveryBookedFeeCents: 800,
    });
    await cancel(t, id);
    expect(cancels(t, id)).toEqual([expect.objectContaining({ deliveryId: booking.courier() })]);
  });
});
