import { inject, beforeEach, describe, expect, it } from "vitest";

import {
  absorbed,
  accepted,
  CANCEL_REASON,
  cancelled,
  completed,
  confirmed,
  counts,
  deliver,
  drafted,
  everythingStored,
  ids,
  ITEMS_LINE,
  MINUTE,
  REF,
  refunded,
  registered,
  sql,
  take,
  updated,
  verified,
  wholeOrder,
  wipe,
} from "./helpers";
import type { Event } from "./helpers";
import { uuidv7 } from "../../src/lib/ids";

const { skip } = inject("integration");
const AT = Date.parse("2027-03-10T17:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

describe.skipIf(skip !== undefined)(`the facts kept from events ${skip ?? ""}`, () => {
  beforeEach(wipe);

  it("keeps an order's steps and the two amounts the reports add up", async () => {
    const o = ids();
    await take(wholeOrder(o, AT, 2345));
    const rows = await sql("select * from analytics.orders");
    expect(rows).toHaveLength(1);
    expect(JSON.parse(JSON.stringify(rows[0]))).toMatchObject({
      last_at: iso(AT + 45 * MINUTE),
      drafted_at: iso(AT),
      confirmed_at: iso(AT + 2 * MINUTE),
      accepted_at: iso(AT + 5 * MINUTE),
      completed_at: iso(AT + 45 * MINUTE),
      declined_at: null,
      cancelled_at: null,
      cancelled_by: null,
      items_cents: 2345,
      service_fee_cents: 250,
    });
  });

  it("keeps the onboarding steps, the earliest time each was reached", async () => {
    const { userId } = ids();
    await take([
      registered(userId, AT),
      updated(userId, ["firstName", "language"], AT + MINUTE),
      updated(userId, ["addresses", "defaultAddress"], AT + 2 * MINUTE),
      updated(userId, ["firstName"], AT + 9 * MINUTE),
      verified(userId, AT + 3 * MINUTE),
    ]);
    const rows = await sql("select * from analytics.people");
    expect(rows).toHaveLength(1);
    expect(JSON.parse(JSON.stringify(rows[0]))).toMatchObject({
      last_at: iso(AT + 9 * MINUTE),
      registered_at: iso(AT),
      named_at: iso(AT + MINUTE),
      address_at: iso(AT + 2 * MINUTE),
      verified_at: iso(AT + 3 * MINUTE),
    });
  });

  it("gives a person, a vendor and an order one random id each, whatever event names them", async () => {
    const first = ids();
    const second = ids({ userId: first.userId, vendorId: first.vendorId });
    await take([
      registered(first.userId, AT),
      ...wholeOrder(first, AT + MINUTE),
      ...wholeOrder(second, AT + 90 * MINUTE),
    ]);
    const orders = await sql<{ order_id: string; person_id: string; vendor_id: string }>(
      "select order_id, person_id, vendor_id from analytics.orders",
    );
    const people = await sql<{ person_id: string }>("select person_id from analytics.people");
    expect(new Set(orders.map((o) => o.order_id)).size).toBe(2);
    expect(people).toHaveLength(1);
    expect(orders.map((o) => o.person_id)).toEqual([people[0]?.person_id, people[0]?.person_id]);
    expect(new Set(orders.map((o) => o.vendor_id)).size).toBe(1);
  });

  it("stores no raw id, ref, item, reason or refund id anywhere", async () => {
    const o = ids();
    const refund = refunded(o, AT + 60 * MINUTE);
    const events = [
      registered(o.userId, AT),
      ...wholeOrder(o, AT + MINUTE),
      cancelled(o, AT + 50 * MINUTE),
      absorbed(o, AT + 20 * MINUTE),
      refund,
    ];
    await take(events);
    const stored = await everythingStored();
    expect(stored).toContain("orders ");
    expect(stored).toContain("over_cap ");
    expect(stored).toContain("refunds ");
    for (const secret of [
      o.orderId,
      o.userId,
      o.vendorId,
      String(refund.body.data["refundId"]),
      REF,
      ITEMS_LINE,
      CANCEL_REASON,
      ...events.map((e) => e.body.id),
    ]) {
      expect(stored).not.toContain(secret);
    }
  });

  it("applies a repeated event once", async () => {
    const o = ids();
    const events = [...wholeOrder(o, AT), refunded(o, AT + 60 * MINUTE)];
    await take(events);
    const once = await everythingStored();
    await take(events);
    expect(await everythingStored()).toBe(once);
    expect((await counts()).refunds).toBe(1);
  });

  it("keeps a booking's refund with no order", async () => {
    await take([refunded(ids(), AT, 900, { refType: "booking" })]);
    expect(
      await sql("select ref_type, order_id, amount_cents, reason_kind from analytics.refunds"),
    ).toEqual([
      { ref_type: "booking", order_id: null, amount_cents: 900, reason_kind: "item_issue" },
    ]);
    expect(await counts()).toMatchObject({ orders: 0, refunds: 1 });
  });

  it("counts a refund once, even when it is sent again long after its event was forgotten", async () => {
    const o = ids();
    const sent = [refunded(o, AT), refunded(ids(), AT, 100, { refType: "booking" })];
    await take(sent);
    // Ops replay it by hand: a new envelope, and the ids of handled events were pruned by then.
    await sql("delete from analytics.processed_events");
    await take(sent);
    await take(sent.map((e) => ({ ...e, body: { ...e.body, id: uuidv7() } })));
    expect(await counts()).toMatchObject({ refunds: 2 });
    // Another refund of the same order and amount is another refund.
    await take([refunded(o, AT)]);
    expect(await counts()).toMatchObject({ refunds: 3 });
  });

  it.each([
    ["the earlier first", (events: Event[]) => events],
    ["the later first", (events: Event[]) => [...events].reverse()],
  ])("keeps what the event it keeps the time of said, %s", async (_how, arrange) => {
    const o = ids();
    const over = ids();
    await take(
      arrange([
        confirmed(o, AT, 1500),
        confirmed(o, AT + MINUTE, 9900),
        cancelled(o, AT + 2 * MINUTE, "vendor"),
        cancelled(o, AT + 3 * MINUTE, "system"),
        absorbed(over, AT, 650),
        absorbed(over, AT + MINUTE, 990),
      ]),
    );
    const [row] = await sql(
      `select confirmed_at, items_cents, cancelled_at, cancelled_by from analytics.orders
       where confirmed_at is not null`,
    );
    expect(JSON.parse(JSON.stringify(row))).toEqual({
      confirmed_at: iso(AT),
      items_cents: 1500,
      cancelled_at: iso(AT + 2 * MINUTE),
      cancelled_by: "vendor",
    });
    expect(await sql("select rise_cents, occurred_at from analytics.over_cap")).toEqual([
      { rise_cents: 650, occurred_at: new Date(AT) },
    ]);
  });

  it("starts an order from whichever of its events comes first", async () => {
    const o = ids();
    await take([completed(o, AT + 45 * MINUTE)]);
    expect(await counts()).toMatchObject({ orders: 1, people: 0 });
    await take([accepted(o, AT + 5 * MINUTE), confirmed(o, AT + 2 * MINUTE), drafted(o, AT)]);
    expect(await counts()).toMatchObject({ orders: 1, people: 1 });
    const [row] = await sql<{ drafted_at: Date; last_at: Date; items_cents: number }>(
      "select drafted_at, last_at, items_cents from analytics.orders",
    );
    expect(row?.drafted_at.toISOString()).toBe(iso(AT));
    expect(row?.last_at.toISOString()).toBe(iso(AT + 45 * MINUTE));
    expect(row?.items_cents).toBe(2000);
  });

  it("takes two events of a new person at the same moment as one person", async () => {
    const { userId } = ids();
    const outcomes = await Promise.all(
      [
        registered(userId, AT),
        updated(userId, ["firstName"], AT + 1),
        updated(userId, ["addresses"], AT + 2),
        verified(userId, AT + 3),
      ].map((e) => deliver([e])),
    );
    expect(outcomes.flat()).toEqual(["ack", "ack", "ack", "ack"]);
    expect(await counts()).toMatchObject({ people: 1, pseudonyms: 1 });
  });
});
