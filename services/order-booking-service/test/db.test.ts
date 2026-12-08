import { describe, expect, it } from "vitest";

import * as db from "../src/db";
import { contextOf, postgresDb, postgresStore, postgresTx, withActor } from "../src/db";
import type { Connection } from "../src/db";
import { uuidv7 } from "../src/lib/ids";
import pgtap29 from "../../../infra/db/tests/29_orders.sql?raw";
import pgtap33 from "../../../infra/db/tests/33_bookings.sql?raw";

const pgtap = pgtap29 + pgtap33;

/**
 * The data module's own rules, on a connection that records every statement. What the statements
 * do in Postgres is tested on a real database: pgTAP 29 runs each one verbatim as svc_orders_app,
 * and test/pg runs the store end to end (scripts/test-pg.sh).
 */
function recorder(fail?: { text: string; error: object }, answers: Record<string, unknown[]> = {}) {
  const queries: { text: string; values: readonly unknown[] }[] = [];
  let ended = 0;
  const connection: Connection = {
    query(text, values) {
      queries.push({ text, values });
      if (text === fail?.text) return Promise.reject(Object.assign(new Error("pg"), fail.error));
      return Promise.resolve({ rows: answers[text] ?? [] });
    },
    end() {
      ended += 1;
      return Promise.resolve();
    },
  };
  return { queries, connect: () => Promise.resolve(connection), ended: () => ended };
}

const STATEMENTS = Object.entries(db as Record<string, unknown>).filter(
  (entry): entry is [string, string] => entry[0].endsWith("_SQL") && typeof entry[1] === "string",
);

const order = () =>
  ({
    id: uuidv7(),
    ref: "D1234",
    lines: [],
    totals: {
      itemsSubtotalCents: 0,
      itemsTaxCents: 0,
      feesTaxCents: 0,
      taxCents: 0,
      deliveryFeeCents: 0,
      serviceFeeCents: 0,
      totalCents: 0,
    },
    summaryShownAt: new Date(),
    paymentPlan: { walletCents: 0, linkCents: 0 },
    settlements: [],
    createdAt: new Date(),
    updatedAt: new Date(),
  }) as never;

describe("the data module", () => {
  it("pgTAP 29 and 33 run every statement verbatim as svc_orders_app", () => {
    expect(STATEMENTS.length).toBe(31);
    for (const [name, sql] of STATEMENTS) {
      expect(pgtap.includes(`('${name}', $sql$${sql}$sql$)`), name).toBe(true);
    }
  });

  it("sets each actor's context, transaction-locally, and nothing of another's", () => {
    expect(contextOf({ kind: "user", userId: "u" })).toEqual(["user", "u", "", "", "", ""]);
    expect(
      contextOf({ kind: "vendor", vendorId: "v", vendorRole: "owner", vendorStatus: "paused" }),
    ).toEqual(["vendor", "", "v", "owner", "paused", ""]);
    expect(contextOf({ kind: "staff", staffRole: "ops" })).toEqual([
      "staff",
      "",
      "",
      "",
      "",
      "ops",
    ]);
    expect(contextOf({ kind: "system" })).toEqual(["system", "", "", "", "", ""]);
    expect(db.SET_ACTOR_SQL.match(/, true\)/g)).toHaveLength(6);
  });

  it("runs each unit of work in one transaction, then ends the connection", async () => {
    const r = recorder();
    await withActor(r.connect, { kind: "system" }, () => Promise.resolve(), "write");
    expect(r.queries.map((q) => q.text)).toEqual([
      "begin transaction read write",
      db.SET_ACTOR_SQL,
      "commit",
    ]);
    const s = recorder();
    await postgresStore(s.connect).tx({ kind: "user", userId: "u" }, (tx) => tx.order("x"));
    expect(s.queries[0]?.text).toBe("begin transaction read only");
    expect(s.queries[1]?.values).toEqual(["user", "u", "", "", "", ""]);
    await postgresDb(s.connect).transaction((tx) => tx.query("select 1"));
    expect(s.queries.at(-2)?.text).toBe("select 1");
    expect(r.ended() + s.ended()).toBe(3);
  });

  it("rolls back and still ends the connection when the work fails", async () => {
    const r = recorder({ text: db.ORDER_SQL, error: { code: "40001" } });
    await expect(
      postgresStore(r.connect).tx({ kind: "system" }, (tx) => tx.order("x")),
    ).rejects.toThrow("pg");
    expect(r.queries.at(-1)?.text).toBe("rollback");
    expect(r.ended()).toBe(1);
  });

  it("a booking: a ref taken answers false, a key taken is IDEMPOTENCY_KEY_REUSED", async () => {
    const booking = {
      ...(order() as object),
      slotStart: new Date(),
      slotEnd: new Date(),
      photoKeys: [],
      address: {},
    } as never;
    const ref = recorder({
      text: db.BOOKING_INSERT_SQL,
      error: { code: "23505", constraint: "bookings_ref_key" },
    });
    expect(await postgresTx(await ref.connect()).insertBooking(booking)).toBe(false);
    expect(ref.queries.map((q) => q.text)).toEqual([
      db.INSERT_SAVEPOINT,
      db.BOOKING_INSERT_SQL,
      db.INSERT_ROLLBACK,
    ]);
    const k = recorder({
      text: db.BOOKING_INSERT_SQL,
      error: { code: "23505", constraint: "bookings_idempotency_key_key" },
    });
    await expect(postgresTx(await k.connect()).insertBooking(booking)).rejects.toMatchObject({
      code: "IDEMPOTENCY_KEY_REUSED",
    });
  });

  it("a ref taken answers false and undoes only the insert; a key taken is IDEMPOTENCY_KEY_REUSED", async () => {
    const ref = recorder({
      text: db.ORDER_INSERT_SQL,
      error: { code: "23505", constraint: "orders_ref_key" },
    });
    expect(await postgresTx(await ref.connect()).insertOrder(order())).toBe(false);
    expect(ref.queries.map((q) => q.text)).toEqual([
      db.INSERT_SAVEPOINT,
      db.ORDER_INSERT_SQL,
      db.INSERT_ROLLBACK,
    ]);
    const k = recorder({
      text: db.ORDER_INSERT_SQL,
      error: { code: "23505", constraint: "orders_idempotency_key_key" },
    });
    await expect(postgresTx(await k.connect()).insertOrder(order())).rejects.toMatchObject({
      code: "IDEMPOTENCY_KEY_REUSED",
    });
    const line = recorder({
      text: db.LINES_INSERT_SQL,
      error: { code: "23505", constraint: "order_items_pkey" },
    });
    await expect(postgresTx(await line.connect()).insertOrder(order())).rejects.toMatchObject({
      constraint: "order_items_pkey",
    });
    const other = recorder({ text: db.ORDER_INSERT_SQL, error: { code: "23514" } });
    await expect(postgresTx(await other.connect()).insertOrder(order())).rejects.toMatchObject({
      code: "23514",
    });
    const ok = recorder();
    expect(await postgresTx(await ok.connect()).insertOrder(order())).toBe(true);
    expect(ok.queries.map((q) => q.text)).toEqual([
      db.INSERT_SAVEPOINT,
      db.ORDER_INSERT_SQL,
      db.LINES_UPDATE_SQL,
      db.LINES_INSERT_SQL,
      db.LINES_REMOVE_SQL,
      db.INSERT_RELEASE,
    ]);
  });

  it("a save that changes no row is an error, never a quiet loss", async () => {
    const none = recorder();
    await expect(postgresTx(await none.connect()).saveOrder(order())).rejects.toThrow("not saved");
    const one = recorder(undefined, { [db.ORDER_SAVE_SQL]: [{ id: "x" }] });
    await postgresTx(await one.connect()).saveOrder(order());
    expect(one.queries.at(-1)?.text).toBe(db.LINES_REMOVE_SQL);
  });

  it("a keyed answer stored twice is IDEMPOTENCY_KEY_REUSED", async () => {
    const r = recorder({ text: db.KEYED_INSERT_SQL, error: { code: "23505" } });
    await expect(
      postgresTx(await r.connect()).putKeyed("m", "k", {
        requestHash: "a",
        response: {},
        createdAt: new Date(),
      }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });
  });

  it("a customer's key statement runs as system in its own savepoint, and back (D-127)", async () => {
    const user = { kind: "user", userId: uuidv7() } as const;
    const answer = { requestHash: "a", response: {}, createdAt: new Date() };
    const ok = recorder();
    await postgresTx(await ok.connect(), user).putKeyed("m", "k", answer);
    expect(ok.queries.map((q) => q.text)).toEqual([
      db.KEY_SAVEPOINT,
      db.SET_ACTOR_SQL,
      db.KEYED_INSERT_SQL,
      db.SET_ACTOR_SQL,
      db.KEY_RELEASE,
    ]);
    expect(ok.queries[1]?.values).toEqual(contextOf({ kind: "system" }));
    expect(ok.queries[3]?.values).toEqual(contextOf(user));
    const failed = recorder({ text: db.KEYED_INSERT_SQL, error: { code: "23505" } });
    await expect(
      postgresTx(await failed.connect(), user).putKeyed("m", "k", answer),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });
    expect(failed.queries.map((q) => q.text)).toEqual([
      db.KEY_SAVEPOINT,
      db.SET_ACTOR_SQL,
      db.KEYED_INSERT_SQL,
      db.KEY_ROLLBACK,
    ]);
  });

  it("a mint lease (D-164 amended): an expired one deleted first, then ours unless another's is there; let go only by its holder", async () => {
    const lease = {
      holder: "00000000-0000-4000-8000-000000000001",
      holderHash: "a".repeat(64),
      until: new Date("2026-12-07T12:01:00.000Z"),
    };
    const now = new Date("2026-12-07T12:00:00.000Z");
    const taken = recorder(undefined, { [db.LEASE_INSERT_SQL]: [{ method: "mintLeaseX" }] });
    expect(await postgresTx(await taken.connect()).takeLease("mintLeaseX", "k", lease, now)).toBe(
      true,
    );
    expect(taken.queries).toEqual([
      {
        text: db.LEASE_EXPIRED_DELETE_SQL,
        values: ["mintLeaseX", "k", "2026-12-07T12:00:00.000Z"],
      },
      {
        text: db.LEASE_INSERT_SQL,
        values: [
          "mintLeaseX",
          "k",
          "a".repeat(64),
          JSON.stringify({ holder: lease.holder, until: "2026-12-07T12:01:00.000Z" }),
          "2026-12-07T12:00:00.000Z",
        ],
      },
    ]);
    // Nothing came back: another holder's live lease is there.
    const held = recorder();
    expect(await postgresTx(await held.connect()).takeLease("mintLeaseX", "k", lease, now)).toBe(
      false,
    );
    const ours = recorder(undefined, { [db.LEASE_RELEASE_SQL]: [{ method: "mintLeaseX" }] });
    expect(
      await postgresTx(await ours.connect()).releaseLease("mintLeaseX", "k", "a".repeat(64)),
    ).toBe(true);
    expect(ours.queries).toEqual([
      { text: db.LEASE_RELEASE_SQL, values: ["mintLeaseX", "k", "a".repeat(64)] },
    ]);
    const lost = recorder();
    expect(
      await postgresTx(await lost.connect()).releaseLease("mintLeaseX", "k", "b".repeat(64)),
    ).toBe(false);
  });

  it("locks a row only when asked, and keys under method:key", async () => {
    const r = recorder();
    const tx = postgresTx(await r.connect());
    await tx.order("a", true);
    await tx.order("a");
    await tx.lockKey("accept", "k1");
    expect(r.queries.map((q) => q.text)).toEqual([
      db.ORDER_LOCK_SQL,
      db.ORDER_SQL,
      db.KEY_LOCK_SQL,
    ]);
    expect(r.queries[2]?.values).toEqual(["accept:k1"]);
  });
});
