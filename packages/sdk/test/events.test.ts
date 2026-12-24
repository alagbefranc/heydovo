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

  describe("a slow queue, with a run every minute", () => {
    const HOLD_MS = 60_000;
    const waiting = async (count: number) => {
      const clock = new Clock();
      const memory = createMemoryDb(clock.now);
      const ids: string[] = [];
      for (let i = 0; i < count; i++) {
        const envelope = await memory.db.transaction((tx) =>
          writeEvent(tx, memory.outbox, def, input, clock.now),
        );
        ids.push(envelope.id);
      }
      const run = (send: (envelope: { id: string }) => Promise<void>) =>
        flushOutbox({ db: memory.db, store: memory.outbox, send, now: clock.now });
      return { clock, memory, ids, run };
    };

    it("a run stops before its hold ends, so the next one never finds an event it already sent", async () => {
      const { clock, memory, ids, run } = await waiting(10);
      const start = clock.at;
      const sent: string[] = [];
      let nextRun = start + HOLD_MS + 1;
      // Each send takes 10 seconds: ten of them would outlast the hold. The cron does not wait.
      const slow = async (envelope: { id: string }): Promise<void> => {
        sent.push(envelope.id);
        clock.at += 10_000;
        if (clock.at < nextRun) return;
        nextRun += HOLD_MS;
        await run(slow);
      };
      for (let minute = 0; minute < 10 && memory.rows().length > 0; minute++) {
        await run(slow);
        clock.at = Math.max(clock.at, nextRun);
        nextRun = clock.at + HOLD_MS;
      }
      expect([...sent].sort()).toEqual([...ids].sort());
      expect(memory.rows()).toHaveLength(0);
    });

    it("hands back what it did not reach, for the very next run", async () => {
      const { clock, memory, ids, run } = await waiting(5);
      const sent: string[] = [];
      const first = await run((envelope) => {
        sent.push(envelope.id);
        clock.at += 15_000;
        return Promise.resolve();
      });
      expect(first).toEqual({ sent: 2, failed: 0 });
      for (const row of memory.rows()) {
        expect(row).toMatchObject({ claimedUntil: null, attempts: 0, lastError: null });
      }
      const second = await run((envelope) => {
        sent.push(envelope.id);
        return Promise.resolve();
      });
      expect(second).toEqual({ sent: 3, failed: 0 });
      expect([...sent].sort()).toEqual([...ids].sort());
    });

    it("always sends at least one, however slow the claim was", async () => {
      const { clock, memory, run } = await waiting(2);
      const claim = memory.outbox.claim.bind(memory.outbox);
      memory.outbox.claim = async (tx, limit, leaseMs) => {
        const rows = await claim(tx, limit, leaseMs);
        clock.at += 45_000;
        return rows;
      };
      expect(await run(() => Promise.resolve())).toEqual({ sent: 1, failed: 0 });
    });

    it("past its hold it puts nothing back: another run may have those rows by then", async () => {
      const { clock, memory, run } = await waiting(4);
      const others: number[] = [];
      let sends = 0;
      const result = await run(async () => {
        sends++;
        if (sends === 1) throw new Error("the queue refused it at once");
        clock.at += HOLD_MS + 1; // The database or the send took longer than the whole hold.
        others.push(
          (await memory.db.transaction((tx) => memory.outbox.claim(tx, 50, HOLD_MS))).length,
        );
      });
      expect(result).toEqual({ sent: 1, failed: 1 });
      expect(others).toEqual([4]);
      // The failed one and the two not reached are that other run's, and stay its own.
      expect(memory.rows().map((row) => row.claimedUntil)).toEqual(
        Array(3).fill(clock.at + HOLD_MS),
      );
    });

    it("being handed back is not a try: the wait after a first failure stays short", async () => {
      const { clock, memory, run } = await waiting(9);
      const slow = () => {
        clock.at += 15_000;
        return Promise.resolve();
      };
      for (let i = 0; i < 4; i++) await run(slow);
      expect(memory.rows().map((row) => row.attempts)).toEqual([0]);
      await run(() => Promise.reject(Object.assign(new Error("down"), { code: "QUEUE_DOWN" })));
      expect(memory.rows()[0]).toMatchObject({
        attempts: 1,
        lastError: "QUEUE_DOWN",
        availableAt: clock.at + 2_000,
      });
    });

    it("counts a failure before the early stop as handled, and hands back only the rest", async () => {
      const { clock, memory, run } = await waiting(5);
      const tried: string[] = [];
      const result = await run((envelope) => {
        tried.push(envelope.id);
        clock.at += 15_000;
        return tried.length === 1 ? Promise.reject(new Error("no")) : Promise.resolve();
      });
      expect(result).toEqual({ sent: 1, failed: 1 });
      const rows = memory.rows();
      expect(rows.map((row) => row.id)).not.toContain(tried[1]);
      expect(rows.find((row) => row.id === tried[0])).toMatchObject({ attempts: 1 });
      expect(rows.filter((row) => row.attempts === 0 && row.claimedUntil === null)).toHaveLength(3);
    });

    it("stops at half of a hold the caller chose", async () => {
      const { clock, memory } = await waiting(5);
      const result = await flushOutbox({
        db: memory.db,
        store: memory.outbox,
        now: clock.now,
        leaseMs: 15 * 60_000,
        send: () => {
          clock.at += 150_000;
          return Promise.resolve();
        },
      });
      expect(result).toEqual({ sent: 3, failed: 0 });
    });
  });

  describe("a queue that never answers", () => {
    const setup = async (count: number) => {
      const clock = new Clock();
      const memory = createMemoryDb(clock.now);
      const ids: string[] = [];
      for (let i = 0; i < count; i++) {
        clock.at += 1; // One millisecond apart, so the ids have an order.
        const envelope = await memory.db.transaction((tx) =>
          writeEvent(tx, memory.outbox, def, input, clock.now),
        );
        ids.push(envelope.id);
      }
      return { clock, memory, ids };
    };
    const never = () => new Promise<void>(() => undefined);

    it("is given up on, and the others of its type wait too instead of each taking as long", async () => {
      const { clock, memory } = await setup(4);
      let asked = 0;
      const result = await flushOutbox({
        db: memory.db,
        store: memory.outbox,
        now: clock.now,
        sendTimeoutMs: 5,
        send: () => {
          asked++;
          return never();
        },
      });
      expect(asked).toBe(1);
      expect(result).toEqual({ sent: 0, failed: 4 });
      for (const row of memory.rows()) {
        expect(row).toMatchObject({ lastError: "SEND_TIMEOUT", claimedUntil: null });
        expect(row.availableAt).toBeGreaterThan(clock.at);
      }
    });

    it("an event that failed goes behind the new ones, so it never holds them up", async () => {
      const { clock, memory, ids } = await setup(3);
      const order: string[] = [];
      const run = (send: (envelope: { id: string }) => Promise<void>) =>
        flushOutbox({ db: memory.db, store: memory.outbox, send, now: clock.now, limit: 2 });
      await run((envelope) =>
        envelope.id === ids[0] ? Promise.reject(new Error("no")) : Promise.resolve(),
      );
      clock.at += 60_000;
      const later = await memory.db.transaction((tx) =>
        writeEvent(tx, memory.outbox, def, input, clock.now),
      );
      await run((envelope) => {
        order.push(envelope.id);
        return Promise.resolve();
      });
      expect(order).toEqual([ids[2], later.id]);
      await run((envelope) => {
        order.push(envelope.id);
        return Promise.resolve();
      });
      expect(order).toEqual([ids[2], later.id, ids[0]]);
    });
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
    expect(queries[0]?.text).toMatch(/order by attempts, id/);
    expect(queries[0]?.params).toEqual([50, 60_000]);
  });

  it("claim gives the rows in the order they were chosen, which RETURNING does not", async () => {
    const envelope = buildEnvelope(def, input);
    const row = (id: string, attempts: number) => ({ id, envelope, attempts });
    const tx = {
      query: () => Promise.resolve([row("c", 1), row("a", 2), row("b", 1)]),
    } as unknown as SqlTx;
    const claimed = await postgresOutbox("wallet").claim(tx, 50, 60_000);
    expect(claimed.map(({ id }) => id)).toEqual(["b", "c", "a"]);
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
