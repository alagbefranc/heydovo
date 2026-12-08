import { deliveryServiceEvents } from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import { HOLD_CANCEL_AFTER_MS } from "../../src/deadline";
import type { Actor } from "../../src/store";
import { key, meta, must, preparing, staff } from "../helpers";
import { pgSetup, URL } from "./real";
import type { PgT } from "./real";

/**
 * The hold deadline (option C, 2026-12-08) on the real store (svc_orders_app, scripts/test-pg.sh):
 * the sweep's read of the CONFIRMED status event as `system`, the cancellation saved under 0029's
 * constraints (the pickup code only while READY_FOR_PICKUP), its status event as `system`, and
 * `order.cancelled` in the outbox once. The services it calls are test/helpers.ts stand-ins; the
 * logic is in test/deadline.test.ts. The database is shared by every test file, so the sweep sees
 * other tests' open orders too: each assertion is on this test's own order.
 */
const pg = describe.skipIf(URL === undefined);
const SWEEP = "00000000-0000-7000-8000-000000000099";
const SYSTEM: Actor = { kind: "system" };

const confirmedAt = async (t: PgT, id: string) =>
  must(
    (await t.store.tx(SYSTEM, (tx) => tx.statusEvents("order", id))).find(
      (e) => e.to === "CONFIRMED",
    ),
  ).at.getTime();

/** Marked ready by staff (test/helpers.ts `ready` reads `order.ready` from the memory store). */
async function readyPg(t: PgT, fulfilment: "delivery" | "pickup" = "delivery") {
  const d = await preparing(t, { fulfilment });
  await t.h.markReady({ ref: d.ref, actor: staff(), idempotencyKey: key("ready") }, meta());
  return d;
}

/** This order's own calls to a fake, by the order id that starts their idempotency key. */
const own = (calls: Record<string, unknown>[], orderId: string) =>
  calls.filter((c) => String(c["idempotencyKey"]).startsWith(`${orderId}:`));

async function sweepAt(t: PgT, ms: number) {
  t.advance(ms - t.now());
  await t.h.runDue(SWEEP);
}

pg("the hold deadline (real database)", () => {
  it("PREPARING: untouched 1 ms before 6 days after CONFIRMED; at 6 days CANCELLED as system, the hold released whole, order.cancelled once", async () => {
    const t = pgSetup();
    const d = await preparing(t);
    const confirmed = await confirmedAt(t, d.draftId);
    await sweepAt(t, confirmed + HOLD_CANCEL_AFTER_MS - 1);
    expect((await t.row(d.draftId)).status).toBe("PREPARING");

    await sweepAt(t, confirmed + HOLD_CANCEL_AFTER_MS);
    await t.h.runDue(SWEEP);
    const row = await t.row(d.draftId);
    expect(row.status).toBe("CANCELLED");
    expect(row.settlements).toEqual([
      expect.objectContaining({ key: `${d.draftId}:hold-deadline`, kind: "release", done: true }),
    ]);
    expect(own(t.calls(t.fakes.wallet, "release"), d.draftId)).toEqual([
      expect.objectContaining({ amountCents: d.totals.totalCents }),
    ]);
    const events = await t.store.tx(SYSTEM, (tx) => tx.statusEvents("order", d.draftId));
    expect(events.at(-1)).toMatchObject({
      from: "PREPARING",
      to: "CANCELLED",
      actorKind: "system",
      reason: "hold_deadline",
    });
    const cancelled = await t.outbox(d.draftId, "order.cancelled");
    expect(cancelled).toHaveLength(1);
    expect(cancelled[0]?.data).toMatchObject({ by: "system", refundCents: d.totals.totalCents });
  });

  it("READY_FOR_PICKUP (its unclaimed rule stuck): UNCLAIMED, the items charged, the rest given back, the pickup code cleared as 0029 requires", async () => {
    const t = pgSetup();
    const d = await readyPg(t, "pickup");
    // As if the unclaimed rule kept failing: no time to count the pickup hold from.
    await t.store.tx(
      SYSTEM,
      async (tx) => {
        const o = must(await tx.order(d.draftId, true));
        o.readyAt = undefined;
        await tx.saveOrder(o);
      },
      "write",
    );
    expect((await t.row(d.draftId)).pickupCodeHash).toBeDefined();

    await sweepAt(t, (await confirmedAt(t, d.draftId)) + HOLD_CANCEL_AFTER_MS);
    const row = await t.row(d.draftId);
    expect(row.status).toBe("UNCLAIMED");
    expect(row.pickupCodeHash).toBeUndefined();
    expect(row.settlements.map((s) => s.key)).toEqual([
      `${d.draftId}:cancel`,
      `${d.draftId}:capture-kept`,
    ]);
    expect(row.settlements.every((s) => s.done === true)).toBe(true);
    expect(own(t.calls(t.fakes.wallet, "capture"), d.draftId)).toEqual([
      expect.objectContaining({
        splits: expect.objectContaining({ itemsSubtotalCents: 1_997 }) as unknown,
      }),
    ]);
    const events = await t.store.tx(SYSTEM, (tx) => tx.statusEvents("order", d.draftId));
    expect(events.at(-1)).toMatchObject({ to: "UNCLAIMED", actorKind: "system" });
    expect(await t.outbox(d.draftId, "order.cancelled")).toHaveLength(1);
  });

  it("COURIER_ASSIGNED: the hold released, the store compensated once, then the courier cancelled", async () => {
    const t = pgSetup();
    const d = await readyPg(t);
    const deliveryId = must((await t.row(d.draftId)).deliveryId);
    await t.deliver(deliveryServiceEvents["delivery.assigned"], {
      deliveryId,
      orderId: d.draftId,
      provider: "uber_direct",
    });
    expect((await t.row(d.draftId)).status).toBe("COURIER_ASSIGNED");

    await sweepAt(t, (await confirmedAt(t, d.draftId)) + HOLD_CANCEL_AFTER_MS);
    const row = await t.row(d.draftId);
    expect(row.status).toBe("CANCELLED");
    expect(row.settlements.map((s) => s.key)).toEqual([
      `${d.draftId}:hold-deadline`,
      `${d.draftId}:compensate`,
      `${d.draftId}:cancel-delivery`,
    ]);
    expect(row.settlements.every((s) => s.done === true)).toBe(true);
    expect(own(t.calls(t.fakes.wallet, "compensateVendor"), d.draftId)).toEqual([
      expect.objectContaining({ amountCents: 1_897, reasonKind: "over_cap_cancel" }),
    ]);
    expect(own(t.calls(t.fakes.delivery, "cancel"), d.draftId)).toEqual([
      { deliveryId, idempotencyKey: `${d.draftId}:cancel-delivery` },
    ]);
    await t.h.runDue(SWEEP);
    expect(own(t.calls(t.fakes.wallet, "compensateVendor"), d.draftId)).toHaveLength(1);
  });
});
