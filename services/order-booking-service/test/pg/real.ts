import type { Envelope } from "@heydovo/contracts";

import {
  BOOKING_SAVE_SQL,
  ORDER_SAVE_SQL,
  postgresStore,
  urlConnect,
  withActor,
} from "../../src/db";
import type { Connect } from "../../src/db";
import type { Actor, OrderRow } from "../../src/store";
import { must, setup } from "../helpers";

/**
 * The logic on the real Postgres store (the repository's migrations, svc_orders_app, RLS, row
 * locks), with test/helpers.ts's clients. scripts/test-pg.sh sets ORDERS_TEST_DATABASE_URL.
 */
export const URL = process.env["ORDERS_TEST_DATABASE_URL"];
const SYSTEM: Actor = { kind: "system" };

/**
 * A process that dies at the commit of the first transaction that saved an order or a booking (the
 * work's):
 * `before`, the commit never reaches the database (it rolls back); `after`, it commits and the
 * answer is lost on the way back. Once only, then the connection works again.
 */
export function crashOnce(connect: Connect, when: "before" | "after") {
  let armed = false;
  const wrapped: Connect = async () => {
    const c = await connect();
    let saved = false;
    return {
      query: async (text, values) => {
        if (text === ORDER_SAVE_SQL || text === BOOKING_SAVE_SQL) saved = true;
        if (armed && saved && text === "commit") {
          armed = false;
          if (when === "after") await c.query(text, values);
          await c.end();
          throw new Error("connection lost");
        }
        return c.query(text, values);
      },
      end: () => c.end(),
    };
  };
  return {
    connect: wrapped,
    arm: () => {
      armed = true;
    },
  };
}

/** Counts the connections open now. */
function counted(connect: Connect) {
  let open = 0;
  const wrapped: Connect = async () => {
    const c = await connect();
    open += 1;
    return {
      query: (text, values) => c.query(text, values),
      end: () => {
        open -= 1;
        return c.end();
      },
    };
  };
  return { connect: wrapped, open: () => open };
}

export function pgSetup(when: "before" | "after" = "before") {
  const t = setup();
  const connections = counted(urlConnect(must(URL)));
  const crash = crashOnce(connections.connect, when);
  const store = postgresStore(crash.connect);
  (t.deps as { store: unknown }).store = store;
  const sql = <R>(text: string, values: unknown[]) =>
    withActor(
      urlConnect(must(URL)),
      SYSTEM,
      async (db) => (await db.query(text, values)).rows as R[],
    );
  return {
    ...t,
    store,
    crash,
    /** How many connections the logic holds at this moment. */
    openConnections: connections.open,
    row: async (id: string): Promise<OrderRow> =>
      must(await store.tx(SYSTEM, (tx) => tx.order(id))),
    statuses: async (id: string) =>
      (await store.tx(SYSTEM, (tx) => tx.statusEvents("order", id))).map((e) => e.to),
    /** This order's events in the outbox, oldest first. */
    outbox: async (id: string, type?: string): Promise<Envelope[]> =>
      (
        await sql<{ envelope: Envelope }>(
          `select envelope from orders.outbox where envelope->'data'->>'orderId' = $1
           and ($2::text is null or type = $2) order by id`,
          [id, type ?? null],
        )
      ).map((r) => r.envelope),
    sql,
  };
}

export type PgT = ReturnType<typeof pgSetup>;
