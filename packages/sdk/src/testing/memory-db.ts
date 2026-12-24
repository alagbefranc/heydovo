import type { Envelope } from "@heydovo/contracts";

import type { ProcessedStore } from "../events/consumer";
import type { OutboxRow, OutboxStore } from "../events/outbox";
import type { SqlDb, SqlTx } from "../events/sql";

/**
 * An in-memory database for tests of the outbox and consumers. A transaction that throws rolls
 * back everything it wrote, like Postgres. Run transactions one at a time: two interleaved ones
 * see each other's writes and a rollback restores a whole snapshot, so "sent before commit" bugs
 * need the real database (step 3). The stores keep the same rules as the Postgres ones
 * (claim leases, delete on send, record once), so a service's adapter can be checked against
 * the same tests.
 */

interface Row {
  id: string;
  envelope: Envelope;
  createdAt: number;
  availableAt: number;
  claimedUntil: number | null;
  attempts: number;
  lastError: string | null;
}

interface State {
  outbox: Map<string, Row>;
  processed: Map<string, number>;
}

export interface MemoryDb {
  db: SqlDb;
  outbox: OutboxStore;
  processed: ProcessedStore;
  /** What is in the outbox now (a copy), for assertions. */
  rows(): Row[];
  processedIds(): string[];
}

const TX: SqlTx = {
  query: () => Promise.reject(new Error("The memory database has no SQL; use its stores")),
};

export function createMemoryDb(now: () => number = Date.now): MemoryDb {
  let state: State = { outbox: new Map(), processed: new Map() };

  const db: SqlDb = {
    async transaction(fn) {
      const before = structuredClone(state);
      try {
        return await fn(TX);
      } catch (error) {
        state = before;
        throw error;
      }
    },
  };

  const outbox: OutboxStore = {
    insert(_tx, envelope) {
      if (state.outbox.has(envelope.id)) return Promise.reject(new Error("duplicate key"));
      state.outbox.set(envelope.id, {
        id: envelope.id,
        envelope: structuredClone(envelope),
        createdAt: now(),
        availableAt: now(),
        claimedUntil: null,
        attempts: 0,
        lastError: null,
      });
      return Promise.resolve();
    },
    claim(_tx, limit, leaseMs) {
      const at = now();
      const due = [...state.outbox.values()]
        .filter(
          (row) => row.availableAt <= at && (row.claimedUntil === null || row.claimedUntil < at),
        )
        .sort((a, b) => a.attempts - b.attempts || a.id.localeCompare(b.id))
        .slice(0, limit);
      const claimed: OutboxRow[] = due.map((row) => {
        row.claimedUntil = at + leaseMs;
        row.attempts += 1;
        return { id: row.id, envelope: structuredClone(row.envelope), attempts: row.attempts };
      });
      return Promise.resolve(claimed);
    },
    release(_tx, ids) {
      for (const id of ids) {
        const row = state.outbox.get(id);
        if (row === undefined) continue;
        row.claimedUntil = null;
        row.attempts -= 1;
      }
      return Promise.resolve();
    },
    remove(_tx, ids) {
      for (const id of ids) state.outbox.delete(id);
      return Promise.resolve();
    },
    retryLater(_tx, ids, delayMs, errorCode) {
      for (const id of ids) {
        const row = state.outbox.get(id);
        if (row === undefined) continue;
        row.claimedUntil = null;
        row.availableAt = now() + delayMs;
        row.lastError = errorCode;
      }
      return Promise.resolve();
    },
    oldestPendingAgeMs() {
      const created = [...state.outbox.values()].map((row) => row.createdAt);
      return Promise.resolve(created.length === 0 ? null : now() - Math.min(...created));
    },
  };

  const processed: ProcessedStore = {
    recordOnce(_tx, eventId) {
      if (state.processed.has(eventId)) return Promise.resolve(false);
      state.processed.set(eventId, now());
      return Promise.resolve(true);
    },
    prune(_tx, olderThanMs) {
      let removed = 0;
      for (const [id, at] of state.processed) {
        if (now() - at > olderThanMs) {
          state.processed.delete(id);
          removed++;
        }
      }
      return Promise.resolve(removed);
    },
  };

  return {
    db,
    outbox,
    processed,
    rows: () => structuredClone([...state.outbox.values()]),
    processedIds: () => [...state.processed.keys()],
  };
}
