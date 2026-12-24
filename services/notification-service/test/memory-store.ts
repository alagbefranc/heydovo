import type { Envelope } from "@heydovo/contracts";

import type { AlertRow, LogRow, Store, Tx } from "../src/store";

/**
 * An in-memory Store for the logic tests: the same plain reads and writes as src/db.ts (whose SQL
 * runs against Postgres in infra/db/tests/44_notify.sql). A transaction that throws leaves nothing
 * behind, as a rollback would.
 */
export interface MemoryState {
  log: LogRow[];
  events: Envelope[];
  /** Processed event id → when it was recorded. */
  seen: Map<string, number>;
  alerts: AlertRow[];
  consents: Map<string, { granted: boolean; at: Date }>;
  /** `<kind>:<id>` → when (a settled order, an erased person). */
  tombstones: Map<string, Date>;
}

const clone = (state: MemoryState): MemoryState => ({
  log: state.log.map((row) => ({ ...row })),
  events: [...state.events],
  seen: new Map(state.seen),
  alerts: state.alerts.map((row) => ({ ...row })),
  consents: new Map(state.consents),
  tombstones: new Map(state.tombstones),
});

export function createMemoryStore(now: () => number = Date.now) {
  let state: MemoryState = {
    log: [],
    events: [],
    seen: new Map(),
    alerts: [],
    consents: new Map(),
    tombstones: new Map(),
  };
  /** Methods that fail (as a database error would) while listed. */
  const faults = new Set<keyof Tx>();
  /** Every advisory lock key taken, in order (Postgres serialises on them; this store runs one transaction at a time). */
  const locks: string[] = [];

  const txFor = (s: MemoryState): Tx =>
    withFaults({
      lockKey(key) {
        locks.push(key);
        return Promise.resolve();
      },
      logByKey: (key) => Promise.resolve(s.log.find((row) => row.idempotencyKey === key)),
      insertLog(row) {
        if (
          row.idempotencyKey !== undefined &&
          s.log.some((r) => r.idempotencyKey === row.idempotencyKey)
        ) {
          return Promise.reject(Object.assign(new Error("duplicate"), { code: "23505" }));
        }
        s.log.push({ ...row });
        return Promise.resolve();
      },
      markSent(key, providerId) {
        for (const row of s.log) {
          if (row.idempotencyKey === key) Object.assign(row, { status: "sent", providerId });
        }
        return Promise.resolve();
      },
      dropClaim(key) {
        s.log = s.log.filter((row) => !(row.idempotencyKey === key && row.status === "sending"));
        return Promise.resolve();
      },
      writeEvent(envelope) {
        s.events.push(envelope);
        return Promise.resolve();
      },
      recordEvent(id) {
        if (s.seen.has(id)) return Promise.resolve(false);
        s.seen.set(id, now());
        return Promise.resolve(true);
      },
      pruneProcessed(olderThanMs) {
        const before = s.seen.size;
        for (const [id, at] of s.seen) if (at < now() - olderThanMs) s.seen.delete(id);
        return Promise.resolve(before - s.seen.size);
      },
      insertAlert(row) {
        if (!s.alerts.some((a) => a.orderId === row.orderId)) s.alerts.push({ ...row });
        return Promise.resolve();
      },
      settleAlert(orderId, at) {
        for (const a of s.alerts)
          if (a.orderId === orderId && a.settledAt === undefined) a.settledAt = at;
        return Promise.resolve();
      },
      dueAlerts: (now) =>
        Promise.resolve(
          s.alerts
            .filter(
              (a) =>
                a.settledAt === undefined &&
                a.remindedAt === undefined &&
                a.remindAt <= now &&
                a.acceptDeadline > now,
            )
            .slice(0, 50)
            .map((a) => ({ ...a })),
        ),
      markReminded(orderId, at) {
        for (const a of s.alerts) if (a.orderId === orderId) a.remindedAt = at;
        return Promise.resolve();
      },
      marketingConsent: (userId) => Promise.resolve(s.consents.get(userId)?.granted),
      saveMarketingConsent(userId, granted, at) {
        const prior = s.consents.get(userId);
        if (prior === undefined || prior.at <= at) s.consents.set(userId, { granted, at });
        return Promise.resolve();
      },
      eraseUser(userId) {
        s.log = s.log.filter(
          (row) => !(row.recipientType === "user" && row.recipientId === userId),
        );
        s.consents.delete(userId);
        return Promise.resolve();
      },
      addTombstone(kind, id, at) {
        if (!s.tombstones.has(`${kind}:${id}`)) s.tombstones.set(`${kind}:${id}`, at);
        return Promise.resolve();
      },
      hasTombstone: (kind, id) => Promise.resolve(s.tombstones.has(`${kind}:${id}`)),
      orderKnown: (orderId) =>
        Promise.resolve(
          s.alerts.some((a) => a.orderId === orderId) || s.tombstones.has(`order:${orderId}`),
        ),
      alertFor: (orderId) => Promise.resolve(s.alerts.find((a) => a.orderId === orderId)),
      markReadyPrompted(orderId, at) {
        const alert = s.alerts.find(
          (a) => a.orderId === orderId && a.readyPromptedAt === undefined,
        );
        if (alert !== undefined) alert.readyPromptedAt = at;
        return Promise.resolve(alert !== undefined);
      },
      // The paths below run only against the real Postgres (test/integration, D-126): no
      // in-memory copy of them, so a unit test that reaches one fails loudly.
      savePushSubscription: notInMemory,
      deletePushSubscription: notInMemory,
      pushTargets: notInMemory,
      forgetPushSubscription: notInMemory,
      preferences: notInMemory,
      setPreference: notInMemory,
      suppress: notInMemory,
      isSuppressed: () => Promise.resolve(false),
      purge(before) {
        const count = s.log.length;
        s.log = s.log.filter((row) => row.createdAt >= before);
        s.alerts = s.alerts.filter((a) => a.acceptDeadline >= before);
        for (const [key, at] of s.tombstones) if (at < before) s.tombstones.delete(key);
        return Promise.resolve(count - s.log.length);
      },
    });

  function notInMemory(): Promise<never> {
    return Promise.reject(new Error("real Postgres only (test/integration)"));
  }

  function withFaults(tx: Tx): Tx {
    return new Proxy(tx, {
      get(target, name: keyof Tx) {
        if (faults.has(name)) {
          return () => Promise.reject(Object.assign(new Error("db down"), { code: "08006" }));
        }
        return Reflect.get(target, name) as unknown;
      },
    });
  }

  // One transaction at a time, as the advisory lock and the unique key make them in Postgres.
  let queue: Promise<unknown> = Promise.resolve();
  let open = false;

  const store: Store = {
    tx(_actor, work) {
      const run = queue.then(async () => {
        const draft = clone(state);
        open = true;
        try {
          const result = await work(txFor(draft));
          state = draft;
          return result;
        } finally {
          open = false;
        }
      });
      queue = run.catch(() => undefined);
      return run;
    },
  };

  /** Whether a transaction (a database connection, in Postgres) is held right now. */
  const held = () => open;

  return { store, state: () => state, faults, locks, held };
}
