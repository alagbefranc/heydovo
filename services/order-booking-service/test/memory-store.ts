import type { Envelope } from "@heydovo/contracts";

import { refuse } from "../src/refuse";
import type {
  Actor,
  BookingRow,
  KeyedRow,
  OrderRow,
  StatusEventRow,
  Store,
  Tx,
} from "../src/store";

/**
 * An in-memory Store for the logic tests. Transactions run one at a time (as the row lock makes
 * two actions on one order take turns) and a transaction that throws leaves nothing behind, as a
 * rollback would.
 */
export interface MemoryState {
  orders: OrderRow[];
  statusEvents: StatusEventRow[];
  bookings: BookingRow[];
  keyed: Map<string, KeyedRow>;
  events: Envelope[];
  seen: Set<string>;
}

const OPEN = [
  "DRAFT",
  "SUMMARY_SHOWN",
  "AWAITING_PAYMENT",
  "CONFIRMED",
  "ACCEPTED",
  "PREPARING",
  "READY",
  "COURIER_ASSIGNED",
  "PICKED_UP",
  "READY_FOR_PICKUP",
];

const BOOKING_OPEN = [
  "DRAFT",
  "SUMMARY_SHOWN",
  "AWAITING_PAYMENT",
  "BOOKED",
  "ON_THE_WAY",
  "STARTED",
  "FINAL_QUOTE_PENDING",
  "FINAL_APPROVED",
  "DONE",
];

/** `now`: the store's own clock, as the database's (the mint lease's times, D-164 amended). */
export function createMemoryStore(now: () => number = Date.now) {
  let state: MemoryState = {
    orders: [],
    statusEvents: [],
    bookings: [],
    keyed: new Map(),
    events: [],
    seen: new Set(),
  };
  const actors: Actor[] = [];
  let queue: Promise<unknown> = Promise.resolve();
  const copy = <T>(value: T): T => structuredClone(value);
  const clone = (s: MemoryState): MemoryState => ({
    orders: copy(s.orders),
    statusEvents: copy(s.statusEvents),
    bookings: copy(s.bookings),
    keyed: new Map(s.keyed),
    events: [...s.events],
    seen: new Set(s.seen),
  });

  const txOf = (s: MemoryState, actor: Actor): Tx => ({
    order: (id) => Promise.resolve(copy(s.orders.find((o) => o.id === id))),
    orderByRef: (ref) => Promise.resolve(copy(s.orders.find((o) => o.ref === ref))),
    insertOrder: (row) => {
      if (s.orders.some((o) => o.id === row.id || o.idempotencyKey === row.idempotencyKey)) {
        return Promise.reject(refuse("IDEMPOTENCY_KEY_REUSED"));
      }
      if (s.orders.some((o) => o.ref === row.ref)) return Promise.resolve(false);
      s.orders.push(copy(row));
      return Promise.resolve(true);
    },
    insertBooking: (row) => {
      if (s.bookings.some((b) => b.id === row.id || b.idempotencyKey === row.idempotencyKey)) {
        return Promise.reject(refuse("IDEMPOTENCY_KEY_REUSED"));
      }
      if (s.bookings.some((b) => b.ref === row.ref)) return Promise.resolve(false);
      s.bookings.push(copy(row));
      return Promise.resolve(true);
    },
    booking: (id) => Promise.resolve(copy(s.bookings.find((b) => b.id === id))),
    bookingByRef: (ref) => Promise.resolve(copy(s.bookings.find((b) => b.ref === ref))),
    saveBooking: (row) => {
      const i = s.bookings.findIndex((b) => b.id === row.id);
      if (i < 0) return Promise.reject(new Error("no such booking"));
      s.bookings[i] = copy(row);
      return Promise.resolve();
    },
    openBookings: (limit, after) =>
      Promise.resolve(
        copy(
          s.bookings
            .filter(
              (b) =>
                (BOOKING_OPEN.includes(b.status) || b.settlements.some((x) => x.done !== true)) &&
                (after === undefined || b.id > after),
            )
            .sort((a, b) => (a.id < b.id ? -1 : 1))
            .slice(0, limit),
        ),
      ),
    saveOrder: (row) => {
      const i = s.orders.findIndex((o) => o.id === row.id);
      if (i < 0) return Promise.reject(new Error("no such order"));
      s.orders[i] = copy(row);
      return Promise.resolve();
    },
    vendorOrders: (f) => {
      let rows = s.orders
        .filter(
          (o) =>
            o.vendorId === f.vendorId &&
            (f.locationIds === undefined || f.locationIds.includes(o.locationId)) &&
            (f.statuses === undefined || f.statuses.includes(o.status)) &&
            (f.from === undefined || o.createdAt >= f.from) &&
            (f.to === undefined || o.createdAt < f.to),
        )
        .sort((a, b) => (a.id < b.id ? 1 : -1));
      if (f.after !== undefined) rows = rows.filter((o) => f.after === undefined || o.id < f.after);
      return Promise.resolve(copy(rows.slice(0, f.limit)));
    },
    openOrders: (limit, after) =>
      Promise.resolve(
        copy(
          s.orders
            .filter((o) => OPEN.includes(o.status) || o.settlements.some((x) => x.done !== true))
            .filter((o) => after === undefined || o.id > after)
            .sort((a, b) => (a.id < b.id ? -1 : 1))
            .slice(0, limit),
        ),
      ),
    userOrders: (userId) => Promise.resolve(copy(s.orders.filter((o) => o.userId === userId))),
    userBookings: (userId) =>
      Promise.resolve(
        copy(s.bookings.filter((b) => b.userId === userId).sort((a, b) => (a.id < b.id ? -1 : 1))),
      ),
    bookingsToErase: (at, limit) =>
      Promise.resolve(
        copy(
          s.bookings
            .filter(
              (b) =>
                b.eraseAfter !== undefined &&
                b.eraseAfter <= at &&
                (b.address !== undefined || b.notes !== undefined || b.photoKeys.length > 0),
            )
            .slice(0, limit),
        ),
      ),
    ordersToErase: (at, limit) =>
      Promise.resolve(
        copy(
          s.orders
            .filter(
              (o) => o.eraseAfter !== undefined && o.eraseAfter <= at && o.dropoff !== undefined,
            )
            .slice(0, limit),
        ),
      ),
    addStatusEvent: (row) => {
      // 0029's status_events_insert: a customer or vendor records only its own change (42501).
      if (actor.kind !== "system" && row.actorKind !== actor.kind) {
        return Promise.reject(new Error("RLS: status event as another actor"));
      }
      s.statusEvents.push(copy(row));
      return Promise.resolve();
    },
    statusEvents: (refType, refId) =>
      Promise.resolve(
        copy(s.statusEvents.filter((e) => e.refType === refType && e.refId === refId)),
      ),
    lockKey: () => Promise.resolve(),
    keyed: (method, key) => Promise.resolve(copy(s.keyed.get(`${method}:${key}`))),
    putKeyed: (method, key, row) => {
      if (s.keyed.has(`${method}:${key}`)) return Promise.reject(refuse("IDEMPOTENCY_KEY_REUSED"));
      s.keyed.set(`${method}:${key}`, copy(row));
      return Promise.resolve();
    },
    deleteKeyedBefore: (before, limit) => {
      const old = [...s.keyed].filter(([, row]) => row.createdAt < before).slice(0, limit);
      for (const [k] of old) s.keyed.delete(k);
      return Promise.resolve(old.length);
    },
    // As src/db.ts KEYED_LINK_DELETE_SQL (the map's key is `${method}:${key}`).
    deleteLinkAnswersBefore: (before, limit) => {
      const confirms = [
        "requestConfirmation",
        "requestBookingConfirmation",
        "requestExtraConfirmation",
      ];
      // `->> 'field' is not null`: the field is there and not JSON null.
      const holds = (value: unknown) => value !== undefined && value !== null;
      const old = [...s.keyed]
        .filter(([k, row]) => {
          const response = row.response as Record<string, unknown> | null;
          return (
            confirms.includes(k.slice(0, k.indexOf(":"))) &&
            response !== null &&
            typeof response === "object" &&
            (holds(response["pinLinkUrl"]) || holds(response["payLinkUrl"])) &&
            row.createdAt < before
          );
        })
        .sort(([, a], [, b]) => a.createdAt.getTime() - b.createdAt.getTime())
        .slice(0, limit);
      for (const [k] of old) s.keyed.delete(k);
      return Promise.resolve(old.length);
    },
    // As src/db.ts LEASE_EXPIRED_DELETE_SQL then LEASE_INSERT_SQL (on conflict do nothing), on
    // this store's own clock as the database's.
    takeLease: (method, key, holderHash, leaseMs) => {
      const id = `${method}:${key}`;
      const held = s.keyed.get(id);
      const until = (held?.response as { until?: unknown } | undefined)?.until;
      if (
        held !== undefined &&
        method.startsWith("mintLease") &&
        typeof until === "string" &&
        Date.parse(until) <= now()
      ) {
        s.keyed.delete(id);
      }
      if (s.keyed.has(id)) return Promise.resolve(false);
      s.keyed.set(id, {
        requestHash: holderHash,
        response: { until: new Date(now() + leaseMs).toISOString() },
        createdAt: new Date(now()),
      });
      return Promise.resolve(true);
    },
    // As src/db.ts LEASE_RELEASE_SQL: only a lease row, only its own holder's.
    releaseLease: (method, key, holderHash) => {
      const id = `${method}:${key}`;
      const ours = method.startsWith("mintLease") && s.keyed.get(id)?.requestHash === holderHash;
      if (ours) s.keyed.delete(id);
      return Promise.resolve(ours);
    },
    writeEvent: (envelope) => {
      s.events.push(copy(envelope));
      return Promise.resolve();
    },
    isRecorded: (id) => Promise.resolve(s.seen.has(id)),
    recordEvent: (id) => {
      const first = !s.seen.has(id);
      s.seen.add(id);
      return Promise.resolve(first);
    },
  });

  const store: Store = {
    tx<T>(actor: Actor, work: (tx: Tx) => Promise<T>): Promise<T> {
      const run = queue.then(async () => {
        actors.push(actor);
        const draft = clone(state);
        const result = await work(txOf(draft, actor));
        state = draft;
        return result;
      });
      queue = run.catch(() => undefined);
      return run;
    },
  };
  return {
    store,
    actors,
    get state(): MemoryState {
      return state;
    },
  };
}
