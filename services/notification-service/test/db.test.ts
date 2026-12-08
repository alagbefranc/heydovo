import { describe, expect, it } from "vitest";

import * as db from "../src/db";
import { postgresStore, postgresTx, withActor } from "../src/db";
import type { Connection } from "../src/db";
import { uuidv7 } from "../src/lib/ids";
import pgtap from "../../../infra/db/tests/44_notify.sql?raw";
import migration from "../../../infra/db/migrations/0044_notify.sql?raw";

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
  (entry): entry is [string, string] =>
    entry[0].endsWith("_SQL") && entry[0] !== "SET_ACTOR_SQL" && typeof entry[1] === "string",
);

describe("the data module", () => {
  it("pgTAP 31 runs every statement verbatim as svc_notify_app", () => {
    expect(STATEMENTS.length).toBe(30);
    for (const [name, sql] of STATEMENTS) {
      expect(pgtap.includes(`('${name}', $sql$${sql}$sql$)`), name).toBe(true);
    }
  });

  it("a vendor portal transaction carries its vendor for RLS", async () => {
    const r = recorder();
    const vendorId = uuidv7();
    await withActor(
      r.connect,
      { kind: "vendor", vendorId, staffId: uuidv7(), role: "manager", status: "approved" },
      () => Promise.resolve(),
    );
    expect(r.queries[1]).toEqual({ text: db.SET_ACTOR_SQL, values: ["vendor", vendorId] });
  });

  it("the migration keeps no address, phone number or message text", () => {
    expect(migration).not.toMatch(/\b(address|email|phone_e164|body)\s+text\b/);
  });

  it("runs each unit of work in one transaction as the system, then ends it", async () => {
    const r = recorder();
    await withActor(r.connect, { kind: "system" }, () => Promise.resolve(), "write");
    expect(r.queries).toEqual([
      { text: "begin transaction read write", values: [] },
      { text: db.SET_ACTOR_SQL, values: ["system", ""] },
      { text: "commit", values: [] },
    ]);
    expect(r.ended()).toBe(1);
  });

  it("rolls back and still ends the connection when the work fails", async () => {
    const r = recorder({}, db.CONSENT_SQL);
    await expect(
      postgresStore(r.connect).tx({ kind: "system" }, (tx) => tx.marketingConsent(uuidv7())),
    ).rejects.toThrow("boom");
    expect(r.queries.at(-1)?.text).toBe("rollback");
    expect(r.ended()).toBe(1);
  });

  it("erases one person's log rows and consent; purges by age", async () => {
    const r = recorder({ [db.PURGE_LOG_SQL]: [{ id: uuidv7() }, { id: uuidv7() }] });
    const tx = postgresTx(await r.connect());
    const userId = uuidv7();
    await tx.eraseUser(userId);
    const before = new Date("2025-12-03T00:00:00.000Z");
    await expect(tx.purge(before)).resolves.toBe(2);
    expect(r.queries).toEqual([
      { text: db.ERASE_LOG_SQL, values: [userId] },
      { text: db.ERASE_CONSENT_SQL, values: [userId] },
      { text: db.PURGE_LOG_SQL, values: [before.toISOString()] },
      { text: db.PURGE_ALERTS_SQL, values: [before.toISOString()] },
      { text: db.PURGE_TOMBSTONES_SQL, values: [before.toISOString()] },
    ]);
  });

  it("forgets processed event ids with the sdk's prune, the statement pgTAP 31 runs", async () => {
    const r = recorder();
    await postgresTx(await r.connect()).pruneProcessed(1_000);
    expect(r.queries).toHaveLength(1);
    expect(r.queries[0]?.values).toEqual([1_000]);
    expect(r.queries[0]?.text).toMatch(/^delete from notify\.processed_events /);
    expect(pgtap.includes(`$sql$${r.queries[0]?.text ?? "none"}$sql$`)).toBe(true);
  });

  it("tombstones: added once, read by kind and id; an order is known by its alert or its tombstone", async () => {
    const orderId = uuidv7();
    const r = recorder({
      [db.ORDER_KNOWN_SQL]: [{ known: true }],
      [db.TOMBSTONE_SQL]: [{ kind: "user" }],
    });
    const tx = postgresTx(await r.connect());
    const at = new Date("2026-12-03T12:00:00.000Z");
    await tx.addTombstone("order", orderId, at);
    await expect(tx.hasTombstone("user", orderId)).resolves.toBe(true);
    await expect(tx.orderKnown(orderId)).resolves.toBe(true);
    expect(r.queries).toEqual([
      { text: db.TOMBSTONE_ADD_SQL, values: ["order", orderId, at.toISOString()] },
      { text: db.TOMBSTONE_SQL, values: ["user", orderId] },
      { text: db.ORDER_KNOWN_SQL, values: [orderId] },
    ]);
  });

  it("refuses a malformed row", async () => {
    const r = recorder({ [db.LOG_BY_KEY_SQL]: [{ id: "not-a-uuid" }] });
    await expect(postgresTx(await r.connect()).logByKey("k")).rejects.toThrow();
  });
});
