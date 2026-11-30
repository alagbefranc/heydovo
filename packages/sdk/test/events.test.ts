import { EVENTS, Uuid } from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import {
  buildEnvelope,
  flushOutbox,
  outboxMigrationSql,
  parseEvent,
  postgresOutbox,
  postgresProcessed,
  processOnce,
  queueSender,
  stepKey,
  uuidv7,
  writeEvent,
} from "../src";
import type { QueueLike, SqlTx } from "../src";
import { createMemoryDb } from "../src/testing";

const def = EVENTS["payout_account.changed"];
const VENDOR = "0193a5b0-7c3e-7d2a-9f41-000000000002";
const input = {
  data: { vendorId: VENDOR, changedAt: "2026-11-30T02:00:00Z" },
  correlationId: "0193a5b0-7c3e-7d2a-9f41-000000000384",
  idempotencyKey: "payout-account-change-1",
  actor: {
    kind: "vendor" as const,
    id: "0193a5b0-7c3e-7d2a-9f41-000000000004",
    via: "portal" as const,
  },
};

class Clock {
  constructor(public at = Date.parse("2026-11-30T02:00:00Z")) {}
  now = (): number => this.at;
}

const queue = (): QueueLike & { bodies: unknown[]; fail: boolean } => {
  const q = {
    bodies: [] as unknown[],
    fail: false,
    send(body: unknown) {
      if (q.fail) return Promise.reject(Object.assign(new Error("down"), { code: "QUEUE_DOWN" }));
      q.bodies.push(body);
      return Promise.resolve();
    },
  };
  return q;
};

describe("ids", () => {
  it("makes UUID v7 ids the contracts accept, ordered by time", () => {
    const a = uuidv7(1_000);
    const b = uuidv7(2_000);
    expect(Uuid.safeParse(a).success).toBe(true);
    expect(a < b).toBe(true);
    expect(a[14]).toBe("7");
  });
});

describe("outbox", () => {
  it("builds an envelope its contract accepts, and refuses one that breaks it without echoing values", () => {
    const envelope = buildEnvelope(def, input);
    expect(parseEvent(def, envelope).ok).toBe(true);
    expect(() =>
      buildEnvelope(def, { ...input, data: { vendorId: "SECRET-not-a-uuid", changedAt: "x" } }),
    ).toThrow(/data\.vendorId/);
    try {
      buildEnvelope(def, { ...input, data: { vendorId: "SECRET-not-a-uuid", changedAt: "x" } });
    } catch (error) {
      expect(String(error)).not.toContain("SECRET");
    }
  });

  it("writes the event in the state change's transaction: a rollback leaves no event", async () => {
    const memory = createMemoryDb();
    await expect(
      memory.db.transaction(async (tx) => {
        await writeEvent(tx, memory.outbox, def, input);
        throw new Error("the state change failed");
      }),
    ).rejects.toThrow();
    expect(memory.rows()).toHaveLength(0);
    await memory.db.transaction((tx) => writeEvent(tx, memory.outbox, def, input));
    expect(memory.rows()).toHaveLength(1);
  });

  it("sends what is due, then deletes it (a sent row is never kept)", async () => {
    const memory = createMemoryDb();
    const q = queue();
    const envelope = await memory.db.transaction((tx) => writeEvent(tx, memory.outbox, def, input));
    const result = await flushOutbox({
      db: memory.db,
      store: memory.outbox,
      send: queueSender({ [def.type]: [q] }),
    });
    expect(result).toEqual({ sent: 1, failed: 0 });
    expect(q.bodies).toEqual([envelope]);
    expect(memory.rows()).toHaveLength(0);
  });

  it("keeps a row that failed, with only an error code, and tries again later", async () => {
    const clock = new Clock();
    const memory = createMemoryDb(clock.now);
    const q = queue();
    q.fail = true;
    await memory.db.transaction((tx) => writeEvent(tx, memory.outbox, def, input, clock.now));
    const send = queueSender({ [def.type]: [q] });
    expect(await flushOutbox({ db: memory.db, store: memory.outbox, send })).toEqual({
      sent: 0,
      failed: 1,
    });
    const [row] = memory.rows();
    expect(row?.lastError).toBe("QUEUE_DOWN");
    expect(JSON.stringify(row?.lastError)).not.toContain(VENDOR);
    // Not due yet.
    q.fail = false;
    expect(await flushOutbox({ db: memory.db, store: memory.outbox, send })).toEqual({
      sent: 0,
      failed: 0,
    });
    clock.at += 10_000;
    expect(await flushOutbox({ db: memory.db, store: memory.outbox, send })).toEqual({
      sent: 1,
      failed: 0,
    });
  });

  it("never drops an event with no route", async () => {
    const memory = createMemoryDb();
    await memory.db.transaction((tx) => writeEvent(tx, memory.outbox, def, input));
    await flushOutbox({ db: memory.db, store: memory.outbox, send: queueSender({}) });
    expect(memory.rows()[0]?.lastError).toBe("NO_ROUTE");
  });

  it("retries the whole row when one of its queues fails (the other queue's consumer drops the duplicate)", async () => {
    const clock = new Clock();
    const memory = createMemoryDb(clock.now);
    const ok = queue();
    const down = queue();
    down.fail = true;
    await memory.db.transaction((tx) => writeEvent(tx, memory.outbox, def, input, clock.now));
    const send = queueSender({ [def.type]: [ok, down] });
    await flushOutbox({ db: memory.db, store: memory.outbox, send });
    down.fail = false;
    clock.at += 10_000;
    await flushOutbox({ db: memory.db, store: memory.outbox, send });
    expect(ok.bodies).toHaveLength(2);
    expect(down.bodies).toHaveLength(1);
    expect(memory.rows()).toHaveLength(0);
  });

  it("does not hand a claimed row to a second sender before its lease ends", async () => {
    const clock = new Clock();
    const memory = createMemoryDb(clock.now);
    await memory.db.transaction((tx) => writeEvent(tx, memory.outbox, def, input, clock.now));
    const first = await memory.db.transaction((tx) => memory.outbox.claim(tx, 10, 60_000));
    const second = await memory.db.transaction((tx) => memory.outbox.claim(tx, 10, 60_000));
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(0);
    clock.at += 61_000;
    expect(await memory.db.transaction((tx) => memory.outbox.claim(tx, 10, 60_000))).toHaveLength(
      1,
    );
  });

  it("reports how long the oldest unsent event has waited", async () => {
    const clock = new Clock();
    const memory = createMemoryDb(clock.now);
    expect(await memory.db.transaction((tx) => memory.outbox.oldestPendingAgeMs(tx))).toBeNull();
    await memory.db.transaction((tx) => writeEvent(tx, memory.outbox, def, input, clock.now));
    clock.at += 5_000;
    expect(await memory.db.transaction((tx) => memory.outbox.oldestPendingAgeMs(tx))).toBe(5_000);
  });
});

describe("the Postgres stores", () => {
  const recorder = () => {
    const queries: { text: string; params: readonly unknown[] }[] = [];
    const tx: SqlTx = {
      query(text, params = []) {
        queries.push({ text, params });
        return Promise.resolve(text.includes("returning event_id") ? [{ event_id: "x" }] : []);
      },
    };
    return { tx, queries };
  };

  it("send every value as a parameter, never in the SQL text", async () => {
    const { tx, queries } = recorder();
    const envelope = buildEnvelope(def, input);
    await postgresOutbox("wallet").insert(tx, envelope);
    await postgresOutbox("wallet").retryLater(tx, [envelope.id], 1_000, "QUEUE_DOWN");
    await postgresProcessed("wallet").recordOnce(tx, envelope.id);
    for (const { text } of queries) {
      expect(text).not.toContain(VENDOR);
      expect(text).not.toContain(envelope.id);
      expect(text).not.toContain("QUEUE_DOWN");
    }
  });

  it("claim with a row lock that skips rows another sender holds", async () => {
    const { tx, queries } = recorder();
    await postgresOutbox("wallet").claim(tx, 50, 60_000);
    expect(queries[0]?.text).toMatch(/for update skip locked/);
    expect(queries[0]?.params).toEqual([50, 60_000]);
  });

  it("only accept a plain schema name", () => {
    expect(() => postgresOutbox("wallet; drop table x")).toThrow(/schema name/);
    expect(() => postgresProcessed("Wallet")).toThrow(/schema name/);
    expect(() => outboxMigrationSql("wallet.outbox")).toThrow(/schema name/);
  });

  it("create both tables with row level security forced", () => {
    const sql = outboxMigrationSql("wallet");
    expect(sql).toMatch(/create table wallet\.outbox/);
    expect(sql).toMatch(/create table wallet\.processed_events/);
    expect(sql.match(/force row level security/g)).toHaveLength(2);
  });
});

describe("consumers", () => {
  it("check a message against its contract and name only the failing fields", () => {
    const envelope = buildEnvelope(def, input);
    expect(parseEvent(def, envelope)).toMatchObject({ ok: true });
    const bad = parseEvent(def, { ...envelope, data: { vendorId: "SECRET" } });
    expect(bad).toMatchObject({ ok: false });
    expect(JSON.stringify(bad)).not.toContain("SECRET");
    expect(parseEvent(def, { ...envelope, type: "payout.sent" }).ok).toBe(false);
  });

  it("apply an event once: a redelivery changes nothing", async () => {
    const memory = createMemoryDb();
    let applied = 0;
    const handler = (): Promise<void> => {
      applied++;
      return Promise.resolve();
    };
    const id = uuidv7();
    expect(await processOnce(memory.db, memory.processed, id, handler)).toBe("processed");
    expect(await processOnce(memory.db, memory.processed, id, handler)).toBe("duplicate");
    expect(applied).toBe(1);
  });

  it("leave no record when the handler fails, so the redelivery is applied", async () => {
    const memory = createMemoryDb();
    const id = uuidv7();
    await expect(
      processOnce(memory.db, memory.processed, id, () => Promise.reject(new Error("down"))),
    ).rejects.toThrow();
    expect(memory.processedIds()).toHaveLength(0);
    expect(await processOnce(memory.db, memory.processed, id, () => Promise.resolve())).toBe(
      "processed",
    );
  });

  it("derive a downstream idempotency key from the event, the same on every delivery", () => {
    const id = uuidv7();
    expect(stepKey(id, "refund")).toBe(`${id}:refund`);
    expect(stepKey(id, "refund")).toMatch(/^[A-Za-z0-9._:-]{8,128}$/);
    expect(() => stepKey(id, "Refund!")).toThrow();
  });

  it("prune records older than the retention", async () => {
    const clock = new Clock();
    const memory = createMemoryDb(clock.now);
    await processOnce(memory.db, memory.processed, uuidv7(), () => Promise.resolve());
    clock.at += 31 * 24 * 3_600_000;
    const removed = await memory.db.transaction((tx) =>
      memory.processed.prune(tx, 30 * 24 * 3_600_000),
    );
    expect(removed).toBe(1);
  });
});
