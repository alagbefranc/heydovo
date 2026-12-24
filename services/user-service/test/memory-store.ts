import type { Envelope } from "@heydovo/contracts";

import { refuse } from "../src/refuse";
import type {
  Actor,
  AddressRow,
  ConsentRow,
  EmailRow,
  KeyedRow,
  PrivacyRequestRow,
  Store,
  Tx,
  UserRow,
} from "../src/store";

/**
 * An in-memory Store for the logic tests: the same plain reads and writes as src/db.ts (whose SQL
 * runs against Postgres in infra/db/tests/19_users.sql). A transaction that throws leaves nothing
 * behind, as a rollback would. `now` is the test clock (the 72 hours of a dropped address).
 */
export interface MemoryState {
  users: UserRow[];
  bsuids: { bsuid: string; userId: string; pinLinked?: boolean }[];
  addresses: AddressRow[];
  consents: ConsentRow[];
  keyed: Map<string, KeyedRow & { userId: string | undefined; at: number }>;
  events: Envelope[];
  seen: Set<string>;
  emails: EmailRow[];
  /** `phoneE164`: what an open delete request holds (D-119); on no read but `erasureTarget`. */
  requests: (PrivacyRequestRow & { phoneE164?: string | undefined })[];
  answers: { requestId: string; service: string }[];
  holds: { userId: string; releasedAt?: Date }[];
  waitlist: { userId: string; postalPrefix: string }[];
}

const DAY = 86_400_000;

const withoutPhone = (row: MemoryState["requests"][number]): PrivacyRequestRow => {
  const { phoneE164: _held, ...rest } = structuredClone(row);
  return rest;
};

type SyncTx = {
  [K in keyof Tx]: (...args: Parameters<Tx[K]>) => Awaited<ReturnType<Tx[K]>>;
};

export function createMemoryStore(now: () => number) {
  let state: MemoryState = {
    users: [],
    bsuids: [],
    addresses: [],
    consents: [],
    keyed: new Map(),
    events: [],
    seen: new Set(),
    emails: [],
    requests: [],
    answers: [],
    holds: [],
    waitlist: [],
  };
  const actors: Actor[] = [];
  const clone = (s: MemoryState): MemoryState => ({
    ...structuredClone({ ...s, keyed: undefined, seen: undefined }),
    keyed: new Map(s.keyed),
    seen: new Set(s.seen),
  });
  const copy = <T>(value: T): T => structuredClone(value);

  const syncTx = (s: MemoryState, actor: Actor): SyncTx => ({
    user: (id) => copy(s.users.find((u) => u.id === id)),
    userByPhone: (phone) => copy(s.users.find((u) => u.phoneE164 === phone)),
    userByBsuid: (bsuid, pending) => {
      const link = s.bsuids.find((b) => b.bsuid === bsuid);
      const user =
        link === undefined
          ? pending
            ? s.users.find((u) => u.pendingBsuid === bsuid)
            : undefined
          : s.users.find((u) => u.id === link.userId);
      return copy(user);
    },
    insertUser: (row) => {
      if (
        s.users.some(
          (u) => (row.phoneE164 !== undefined && u.phoneE164 === row.phoneE164) || u.id === row.id,
        )
      ) {
        throw Object.assign(new Error("duplicate"), { code: "23505" });
      }
      s.users.push(copy(row));
    },
    saveUser: (row) => {
      if (
        row.phoneE164 !== undefined &&
        s.users.some((u) => u.id !== row.id && u.phoneE164 === row.phoneE164)
      ) {
        throw Object.assign(new Error("duplicate"), { code: "23505" });
      }
      s.users = s.users.map((u) => (u.id === row.id ? copy(row) : u));
    },
    linkBsuid: (bsuid, userId, pinLinked = false) => {
      if (!s.bsuids.some((b) => b.bsuid === bsuid)) s.bsuids.push({ bsuid, userId, pinLinked });
    },
    unlinkPinLinked: (userId) => {
      s.bsuids = s.bsuids.filter((b) => !(b.userId === userId && b.pinLinked === true));
    },
    // System-only tables answer nothing to a user (RLS, pgTAP 19).
    bsuids: (userId) =>
      s.bsuids
        .filter(() => actor.kind === "system")
        .filter((b) => b.userId === userId)
        .map((b) => b.bsuid)
        .sort(),

    addresses: (userId, after, limit) => {
      const mine = s.addresses.filter((a) => a.userId === userId);
      const start = after === undefined ? 0 : mine.findIndex((a) => a.id === after) + 1;
      return copy(after !== undefined && start === 0 ? [] : mine.slice(start, start + limit));
    },
    address: (userId, id) => copy(s.addresses.find((a) => a.userId === userId && a.id === id)),
    insertAddress: (row) => {
      s.addresses.push(copy(row));
    },
    setDefaultAddress: (userId, id) => {
      for (const a of s.addresses) if (a.userId === userId) a.isDefault = a.id === id;
    },
    addToWaitlist: (userId, postalPrefix) => {
      if (!s.waitlist.some((w) => w.userId === userId)) s.waitlist.push({ userId, postalPrefix });
    },

    consents: (userId) => copy(s.consents.filter((c) => c.userId === userId)),
    insertConsent: (row) => {
      s.consents.push(copy(row));
    },

    lockKey: () => undefined,
    keyed: (method, key) => copy(s.keyed.get(`${method}:${key}`)),
    putKeyed: (method, key, userId, row) => {
      if (s.keyed.has(`${method}:${key}`)) throw refuse("IDEMPOTENCY_KEY_REUSED");
      s.keyed.set(`${method}:${key}`, { ...copy(row), userId, at: now() });
    },

    writeEvent: (envelope) => {
      s.events.push(copy(envelope));
    },
    recordEvent: (eventId) => {
      if (s.seen.has(eventId)) return false;
      s.seen.add(eventId);
      return true;
    },

    emails: (userId) =>
      copy(
        s.emails.filter(
          (e) =>
            actor.kind === "system" &&
            e.userId === userId &&
            (e.removedAt === undefined || e.removedAt.getTime() > now() - 3 * DAY),
        ),
      ),
    insertEmail: (row) => {
      s.emails.push(copy(row));
    },
    saveEmail: (row) => {
      s.emails = s.emails.map((e) => (e.id === row.id ? copy(row) : e));
    },
    deleteEmail: (id) => {
      s.emails = s.emails.filter((e) => e.id !== id);
    },

    privacyRequests: (userId) => s.requests.filter((r) => r.userId === userId).map(withoutPhone),
    insertPrivacyRequest: (row, phoneE164) => {
      s.requests.push({ ...copy(row), phoneE164 });
    },
    erasureTarget: (userId) => {
      const open = s.requests.find(
        (r) => r.userId === userId && r.kind === "delete" && r.status === "open",
      );
      if (open === undefined) return undefined;
      return open.phoneE164 === undefined ? {} : { phoneE164: open.phoneE164 };
    },
    dropErasurePhone: (requestId) => {
      for (const r of s.requests) if (r.id === requestId) r.phoneE164 = undefined;
    },
    savePrivacyRequest: (row) => {
      // The table's check (0053): only an open delete request holds a number.
      if (row.status !== "open" && s.requests.some((r) => r.id === row.id && r.phoneE164)) {
        throw Object.assign(new Error("check"), { code: "23514" });
      }
      s.requests = s.requests.map((r) =>
        r.id === row.id ? { ...r, status: row.status, completedAt: row.completedAt } : r,
      );
    },
    flagOverdue: (requestId, at) => {
      for (const r of s.requests) if (r.id === requestId) r.overdueFlaggedAt ??= at;
    },
    overdueRequests: (before, at) =>
      s.requests
        .filter(
          (r) =>
            r.status === "open" &&
            r.overdueFlaggedAt === undefined &&
            ((r.kind === "delete" &&
              r.createdAt < before &&
              !s.holds.some((h) => h.userId === r.userId && h.releasedAt === undefined)) ||
              ((r.kind === "access" || r.kind === "portability") && r.dueAt < at)),
        )
        .slice(0, 100)
        .map(withoutPhone),
    erasureAnswers: (requestId) =>
      s.answers
        .filter((a) => a.requestId === requestId)
        .map((a) => a.service)
        .sort(),
    addErasureAnswer: (requestId, service) => {
      if (!s.answers.some((a) => a.requestId === requestId && a.service === service)) {
        s.answers.push({ requestId, service });
      }
    },
    closedNotErased: (limit) =>
      s.users
        .filter(
          (u) =>
            u.status === "closed" &&
            s.requests.some(
              (r) =>
                r.userId === u.id &&
                r.kind === "delete" &&
                r.status === "open" &&
                !s.answers.some((a) => a.requestId === r.id && a.service === "user-service"),
            ),
        )
        .slice(0, limit)
        .map((u) => u.id),
    eraseOwnPart: (userId) => {
      s.bsuids = s.bsuids.filter((b) => b.userId !== userId);
      s.addresses = s.addresses.filter((a) => a.userId !== userId);
      s.emails = s.emails.filter((e) => e.userId !== userId);
      s.waitlist = s.waitlist.filter((w) => w.userId !== userId);
      for (const [key, row] of s.keyed) {
        if (row.userId === userId && !key.startsWith("closeAccount:")) s.keyed.delete(key);
      }
    },
    purgeDroppedEmails: () => {
      for (const [k, row] of s.keyed) {
        if (k.startsWith("saveEmailAddress:") && row.at <= now() - 3 * DAY) s.keyed.delete(k);
      }
      const before = s.emails.length;
      s.emails = s.emails.filter(
        (e) => e.removedAt === undefined || e.removedAt.getTime() > now() - 3 * DAY,
      );
      return before - s.emails.length;
    },
  });

  /** Each method answers through a promise, as the database does, so a throw is a rejection. */
  const tx = (s: MemoryState, actor: Actor): Tx => {
    const methods = syncTx(s, actor) as unknown as Record<string, (...args: unknown[]) => unknown>;
    return Object.fromEntries(
      Object.entries(methods).map(([name, method]) => [
        name,
        (...args: unknown[]) => Promise.resolve().then(() => method(...args)),
      ]),
    ) as unknown as Tx;
  };

  const store: Store = {
    async tx(actor, work) {
      actors.push(actor);
      const draft = clone(state);
      const result = await work(tx(draft, actor));
      state = draft;
      return result;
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
