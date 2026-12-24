import { afterAll, describe, expect, it } from "vitest";

import { urlConnect, withActor } from "../../src/db";
import type { Actor, Settlement } from "../../src/store";
import { confirmed, key, meta, MINUTE, must, preparing, staff } from "../helpers";
import { pgSetup, URL } from "./real";
import type { PgT } from "./real";

/**
 * What staff are told, on the real store (svc_orders_app, scripts/test-pg.sh): the waits and marks
 * kept in `settlements`, the sweep's list (`settlements_pending`) keeping a refused step until it is
 * told, and the hourly limit as a lease on the database's clock, which no test clock moves. The
 * database is shared by every test file, so a record may count other tests' orders too: each
 * assertion is on this test's own order, or on how many records there are.
 */
const pg = describe.skipIf(URL === undefined);
const SWEEP = "00000000-0000-7000-8000-000000000099";
const SYSTEM: Actor = { kind: "system" };

/** As if the hour since the last record had passed. */
const hourPassed = () =>
  withActor(
    urlConnect(must(URL)),
    SYSTEM,
    (db) => db.query("delete from orders.idempotency where method = 'mintLeaseAlert'", []),
    "write",
  );

async function sweepAfter(t: PgT, minutes: number) {
  t.advance(minutes * MINUTE);
  await t.h.runDue(SWEEP);
}

const records = (t: PgT, kind: string) =>
  t.alerts.map((a) => a.record).filter((r) => r["kind"] === kind);

async function cancelledPg(t: PgT) {
  const d = await confirmed(t);
  await t.h.cancel(
    { refId: d.draftId, by: "user", reason: "no", confirm: true, idempotencyKey: key() },
    meta(),
  );
  return d.draftId;
}

const release = async (t: PgT, id: string): Promise<Settlement> =>
  must((await t.row(id)).settlements.find((s) => s.kind === "release"));

/** Whether the sweep still reads this order. */
async function listed(t: PgT, id: string): Promise<boolean> {
  let after: string | undefined;
  for (;;) {
    const page = await t.store.tx(SYSTEM, (tx) => tx.openOrders(200, after));
    if (page.some((o) => o.id === id)) return true;
    if (page.length < 200) return false;
    after = page.at(-1)?.id;
  }
}

pg("what staff are told (real database)", () => {
  afterAll(async () => {
    await hourPassed();
  });

  it("a release failing for an hour: its waits saved, told once, tried until it is taken", async () => {
    const t = pgSetup();
    await hourPassed();
    t.control.fails.release = "UNAVAILABLE";
    const id = await cancelledPg(t);
    const since = new Date(t.now()).toISOString();
    expect(await release(t, id)).toMatchObject({ since });
    await sweepAfter(t, 61);
    expect(await release(t, id)).toMatchObject({
      since,
      triedAt: new Date(t.now()).toISOString(),
    });
    expect(records(t, "settlement_stuck")).toEqual([]);

    await sweepAfter(t, 1);
    expect(records(t, "settlement_stuck")).toHaveLength(1);
    expect(await release(t, id)).toMatchObject({ told: true });
    expect((await release(t, id)).done).toBeUndefined();

    // Another one stuck within the hour (the database's own): it waits for the next record.
    const next = await cancelledPg(t);
    await sweepAfter(t, 61);
    await sweepAfter(t, 1);
    expect(records(t, "settlement_stuck")).toHaveLength(1);
    expect((await release(t, next)).told).toBeUndefined();
    await hourPassed();
    await sweepAfter(t, 1);
    expect(records(t, "settlement_stuck")).toHaveLength(2);
    expect(await release(t, next)).toMatchObject({ told: true });

    delete t.control.fails.release;
    await sweepAfter(t, 10);
    expect(await release(t, id)).toMatchObject({ done: true });
    expect(await release(t, next)).toMatchObject({ done: true });
    expect(await listed(t, id)).toBe(false);
  });

  it("refused for good: on the sweep's list until staff are told, then off it", async () => {
    const t = pgSetup();
    await hourPassed();
    t.control.fails.release = "NOT_FOUND";
    const id = await cancelledPg(t);
    expect(await release(t, id)).toMatchObject({ refused: true });
    expect((await release(t, id)).done).toBeUndefined();
    expect(await listed(t, id)).toBe(true);

    t.control.kvFails = true;
    await sweepAfter(t, 1);
    expect(await listed(t, id)).toBe(true);
    t.control.kvFails = false;
    await sweepAfter(t, 1);
    expect(records(t, "settlement_refused")).toHaveLength(1);
    expect(await release(t, id)).toMatchObject({ refused: true, done: true });
    expect(await listed(t, id)).toBe(false);
  });

  it("two sweeps at the same moment: one record, the step marked once", async () => {
    const t = pgSetup();
    await hourPassed();
    t.control.fails.release = "NOT_FOUND";
    const id = await cancelledPg(t);
    t.advance(MINUTE);
    await Promise.all([t.h.runDue(SWEEP), t.h.runDue(SWEEP)]);
    await sweepAfter(t, 1);
    expect(records(t, "settlement_refused")).toHaveLength(1);
    expect(await release(t, id)).toMatchObject({ done: true });
  });

  it("a courier refused five times: the count saved with the order, told once, gone once assigned", async () => {
    const t = pgSetup();
    await hourPassed();
    t.control.fails.book = "NO_COVERAGE";
    const d = await preparing(t);
    await t.h.markReady({ ref: d.ref, actor: staff(), idempotencyKey: key("ready") }, meta());
    const tries = async () =>
      (await t.row(d.draftId)).settlements.find((s) => s.kind === "courier_tries");
    expect(await tries()).toMatchObject({ refusals: 1, done: true });
    for (const minutes of [1, 1, 2, 2]) await sweepAfter(t, minutes);
    expect(await tries()).toMatchObject({ refusals: 5 });
    expect((await tries())?.told).toBeUndefined();
    await sweepAfter(t, 1);
    expect(records(t, "courier_refused")).toMatchObject([{ refType: "order" }]);
    expect(records(t, "courier_refused")[0]).not.toHaveProperty("step");
    expect(await tries()).toMatchObject({ refusals: 5, told: true });
    await hourPassed();
    await sweepAfter(t, 1);
    expect(records(t, "courier_refused")).toHaveLength(1);

    await t.h.cancel(
      {
        refId: d.draftId,
        by: "staff",
        reason: "no courier",
        confirm: true,
        idempotencyKey: key(),
      },
      meta(),
    );
    expect(await tries()).toBeUndefined();
  });
});
