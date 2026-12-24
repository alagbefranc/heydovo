import { Client } from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";

import * as db from "../src/db";
import { hyperdriveConnect, postgresDb, postgresStore, postgresTx, withSystem } from "../src/db";
import type { Connection } from "../src/db";
import { uuidv7 } from "../src/lib/ids";
import pgtap from "../../../infra/db/tests/26_delivery.sql?raw";
import { DROPOFF, PICKUP, START } from "./helpers";

interface Recorded {
  text: string;
  values: readonly unknown[];
}

/** A connection that records every statement and answers from `answers` (by exact text). */
function recorder(answers: Record<string, unknown[]> = {}, fail?: string) {
  const queries: Recorded[] = [];
  let ended = 0;
  const connection: Connection = {
    query(text, values) {
      queries.push({ text, values });
      if (text === fail) return Promise.reject(Object.assign(new Error("boom"), { code: "40001" }));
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

const at = new Date(START);
const quoteRecord = {
  id: uuidv7(),
  provider: "uber_direct",
  provider_quote_id: "dqt_1",
  pickup: JSON.stringify(PICKUP),
  dropoff: DROPOFF,
  order_value_cents: "4250",
  ready_at: at,
  fee_cents: 799,
  eta_at: at.toISOString(),
  expires_at: at,
  created_at: at,
};

describe("the data module", () => {
  it("pgTAP 25 runs every statement verbatim as svc_delivery_app", () => {
    expect(STATEMENTS.length).toBe(21);
    for (const [name, sql] of STATEMENTS) {
      expect(pgtap.includes(`('${name}', $sql$${sql}$sql$)`), name).toBe(true);
    }
  });

  it("runs each unit of work in one transaction as system, then ends it", async () => {
    const r = recorder();
    await withSystem(r.connect, () => Promise.resolve(), "write");
    expect(r.queries.map((q) => q.text)).toEqual([
      "begin transaction read write",
      db.SET_ACTOR_SQL,
      "commit",
    ]);
    const s = recorder();
    await postgresStore(s.connect).tx((tx) => tx.providerConfigs());
    expect(s.queries[0]?.text).toBe("begin transaction read only");
    await postgresDb(s.connect).transaction((tx) => tx.query("select 1"));
    expect(s.queries.at(-2)?.text).toBe("select 1");
    expect(r.ended() + s.ended()).toBe(3);
  });

  it("rolls back and still ends the connection when the work fails", async () => {
    const r = recorder({}, db.QUOTE_SQL);
    await expect(postgresStore(r.connect).tx((tx) => tx.quote(uuidv7()))).rejects.toThrow("boom");
    expect(r.queries.at(-1)?.text).toBe("rollback");
    expect(r.ended()).toBe(1);
  });

  it("reads rows with zod: snapshots as JSON (text or object), numbers, times, nulls", async () => {
    const r = recorder({
      [db.QUOTE_SQL]: [quoteRecord],
      [db.CONFIGS_SQL]: [{ provider: "uber_direct", enabled: true, regions: null, priority: 1 }],
      [db.ERASURES_DUE_SQL]: [{ user_id: quoteRecord.id }],
      [db.PROVIDER_EVENT_SQL]: [{ provider_event_id: "evt_1" }],
    });
    const tx = postgresTx(await r.connect());
    expect(await tx.quote(quoteRecord.id)).toMatchObject({
      pickup: PICKUP,
      dropoff: DROPOFF,
      orderValueCents: 4250,
      etaAt: at,
    });
    expect(await tx.providerConfigs()).toEqual([
      { provider: "uber_direct", enabled: true, regions: undefined, priority: 1 },
    ]);
    expect(await tx.erasuresDue()).toEqual([quoteRecord.id]);
    expect(await tx.delivery(uuidv7())).toBeUndefined();
    const event = {
      provider: "uber_direct" as const,
      providerEventId: "evt_1",
      deliveryId: uuidv7(),
      type: "event.delivery_status",
      status: "pickup",
      at,
    };
    expect(await tx.recordProviderEvent(event)).toBe(true);
    const bad = recorder({ [db.QUOTE_SQL]: [{ ...quoteRecord, provider: "doordash" }] });
    await expect(postgresTx(await bad.connect()).quote(uuidv7())).rejects.toThrow();
  });

  it("writes a quote's snapshots as JSON text and a cleared one as null", async () => {
    const r = recorder();
    const tx = postgresTx(await r.connect());
    await tx.insertQuote({
      id: uuidv7(),
      provider: "uber_direct",
      providerQuoteId: "dqt_1",
      pickup: PICKUP,
      dropoff: undefined,
      orderValueCents: 1,
      readyAt: at,
      feeCents: 1,
      etaAt: at,
      expiresAt: at,
      createdAt: at,
    });
    expect(r.queries[0]?.values.slice(3, 5)).toEqual([JSON.stringify(PICKUP), null]);
  });

  it("lists the deliveries to poll since a time, bounded (D-151)", async () => {
    const row = {
      id: uuidv7(),
      order_id: uuidv7(),
      provider: "uber_direct",
      quote_id: uuidv7(),
      book_key: "k",
      status: "assigned",
      provider_delivery_id: "del_1",
      fee_cents: "812",
      eta_at: null,
      tracking_url: null,
      courier_first_name: "Robo",
      cancel_requested_at: null,
      created_at: at,
      updated_at: at.toISOString(),
    };
    const r = recorder({ [db.DELIVERIES_TO_POLL_SQL]: [row] });
    const tx = postgresTx(await r.connect());
    expect(await tx.deliveriesToPoll(at, 20)).toEqual([
      expect.objectContaining({ id: row.id, status: "assigned", providerDeliveryId: "del_1" }),
    ]);
    expect(r.queries[0]?.values).toEqual([at.toISOString(), 20]);
  });

  it("locks a delivery only when asked, and keys under method:key", async () => {
    const r = recorder();
    const tx = postgresTx(await r.connect());
    await tx.delivery("a", true);
    await tx.delivery("a");
    await tx.lockKey("book", "k1");
    expect(r.queries.map((q) => q.text)).toEqual([
      db.DELIVERY_LOCK_SQL,
      db.DELIVERY_SQL,
      db.KEY_LOCK_SQL,
    ]);
    expect(r.queries[2]?.values).toEqual(["book:k1"]);
  });
});

describe("the Hyperdrive connection", () => {
  const connect = hyperdriveConnect({
    connectionString: "postgres://nobody@localhost:5432/none",
  } as Hyperdrive);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("listens for the client's errors, so a dropped socket is no uncaught error", async () => {
    const opened = vi.spyOn(Client.prototype, "connect").mockImplementation(() => undefined);
    vi.spyOn(Client.prototype, "end").mockImplementation(() => undefined);
    const connection = await connect();
    const client = opened.mock.contexts[0] as Client;
    expect(client.emit("error", new Error("This socket has been closed"))).toBe(true);
    await connection.end();
  });

  it("a connection that fails to open is closed, and its own error is the one reported", async () => {
    vi.spyOn(Client.prototype, "connect").mockRejectedValue(new Error("timeout expired"));
    const end = vi.spyOn(Client.prototype, "end").mockRejectedValue(new Error("not connected"));
    await expect(connect()).rejects.toThrow("timeout expired");
    expect(end).toHaveBeenCalledTimes(1);
  });
});
