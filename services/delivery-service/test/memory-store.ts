import type { Envelope } from "@heydovo/contracts";

import type {
  DeliveryRow,
  KeyedRow,
  ProviderConfigRow,
  ProviderEventRow,
  QuoteRow,
  Store,
  Tx,
} from "../src/store";

/**
 * An in-memory Store for the logic tests: the same plain reads and writes as src/db.ts (whose SQL
 * runs against Postgres in infra/db/tests/26_delivery.sql). A transaction that throws leaves
 * nothing behind, as a rollback would.
 */
export interface MemoryState {
  configs: ProviderConfigRow[];
  quotes: QuoteRow[];
  deliveries: DeliveryRow[];
  providerEvents: ProviderEventRow[];
  keyed: Map<string, KeyedRow>;
  events: Envelope[];
  seen: Set<string>;
  erasures: { userId: string; closedAt: Date; answeredAt?: Date | undefined }[];
}

const IN_FLIGHT = new Set(["requested"]);

export function createMemoryStore() {
  /** Every read of a delivery and whether it asked for the row lock (FOR UPDATE in src/db.ts). */
  const deliveryReads: { id: string; lock: boolean }[] = [];
  let state: MemoryState = {
    configs: [{ provider: "uber_direct", enabled: true, priority: 1 }],
    quotes: [],
    deliveries: [],
    providerEvents: [],
    keyed: new Map(),
    events: [],
    seen: new Set(),
    erasures: [],
  };
  const clone = (s: MemoryState): MemoryState => ({
    ...structuredClone({ ...s, keyed: undefined, seen: undefined }),
    keyed: new Map(s.keyed),
    seen: new Set(s.seen),
  });
  const copy = <T>(value: T): T => structuredClone(value);

  function txOn(s: MemoryState): Tx {
    return {
      providerConfigs: () => Promise.resolve(copy(s.configs)),
      insertQuote: (row) => {
        s.quotes.push(copy(row));
        return Promise.resolve();
      },
      quote: (id) => Promise.resolve(copy(s.quotes.find((q) => q.id === id))),
      delivery: (id, lock = false) => {
        deliveryReads.push({ id, lock });
        return Promise.resolve(copy(s.deliveries.find((d) => d.id === id)));
      },
      deliveryForOrder: (orderId) =>
        Promise.resolve(
          copy(s.deliveries.find((d) => d.orderId === orderId && d.status !== "refused")),
        ),
      refusedForOrder: (orderId) =>
        Promise.resolve(
          copy(s.deliveries.find((d) => d.orderId === orderId && d.status === "refused")),
        ),
      deliveryForQuote: (quoteId) =>
        Promise.resolve(
          copy(s.deliveries.find((d) => d.quoteId === quoteId && d.status !== "refused")),
        ),
      deliveryByProviderId: (provider, id) =>
        Promise.resolve(copy(s.deliveries.find((d) => d.providerDeliveryId === id))),
      deliveriesToPoll: (since, limit) =>
        Promise.resolve(
          copy(
            s.deliveries
              .filter(
                (d) =>
                  ["created", "assigned", "picked_up"].includes(d.status) &&
                  d.providerDeliveryId !== undefined &&
                  d.createdAt >= since,
              )
              .sort((a, b) => a.updatedAt.getTime() - b.updatedAt.getTime())
              .slice(0, limit),
          ),
        ),
      insertDelivery: (row) => {
        if (s.deliveries.some((d) => d.orderId === row.orderId && d.status !== "refused")) {
          return Promise.reject(Object.assign(new Error("unique"), { code: "23505" }));
        }
        s.deliveries.push(copy(row));
        return Promise.resolve();
      },
      saveDelivery: (row) => {
        const i = s.deliveries.findIndex((d) => d.id === row.id);
        s.deliveries[i] = copy(row);
        return Promise.resolve();
      },
      recordProviderEvent: (row) => {
        if (s.providerEvents.some((e) => e.providerEventId === row.providerEventId)) {
          return Promise.resolve(false);
        }
        s.providerEvents.push(copy(row));
        return Promise.resolve(true);
      },
      lockKey: () => Promise.resolve(),
      keyed: (method, key) => Promise.resolve(copy(s.keyed.get(`${method}:${key}`))),
      putKeyed: (method, key, row) => {
        s.keyed.set(`${method}:${key}`, copy(row));
        return Promise.resolve();
      },
      writeEvent: (envelope) => {
        s.events.push(copy(envelope));
        return Promise.resolve();
      },
      recordEvent: (eventId) => {
        if (s.seen.has(eventId)) return Promise.resolve(false);
        s.seen.add(eventId);
        return Promise.resolve(true);
      },
      pruneEvents: () => Promise.resolve(),
      scrubSnapshots: (now) => {
        let n = 0;
        for (const q of s.quotes) {
          if (q.pickup === undefined && q.dropoff === undefined) continue;
          if (q.expiresAt > now) continue;
          if (s.deliveries.some((d) => d.quoteId === q.id && IN_FLIGHT.has(d.status))) continue;
          q.pickup = undefined;
          q.dropoff = undefined;
          n += 1;
        }
        return Promise.resolve(n);
      },
      addErasure: (userId, closedAt) => {
        if (!s.erasures.some((e) => e.userId === userId)) s.erasures.push({ userId, closedAt });
        return Promise.resolve();
      },
      erasuresDue: () =>
        Promise.resolve(
          s.erasures
            .filter(
              (e) =>
                e.answeredAt === undefined &&
                !s.quotes.some(
                  (q) =>
                    q.createdAt <= e.closedAt &&
                    (q.pickup !== undefined || q.dropoff !== undefined),
                ),
            )
            .map((e) => e.userId),
        ),
      markErased: (userId, at) => {
        const e = s.erasures.find((x) => x.userId === userId);
        if (e !== undefined) e.answeredAt = at;
        return Promise.resolve();
      },
    };
  }

  const store: Store = {
    async tx(work) {
      const draft = clone(state);
      const result = await work(txOn(draft));
      state = draft;
      return result;
    },
  };
  return {
    store,
    deliveryReads,
    get state() {
      return state;
    },
  };
}
