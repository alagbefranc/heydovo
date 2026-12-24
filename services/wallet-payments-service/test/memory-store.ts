import type { Envelope, RefType } from "@heydovo/contracts";

import { isBalanced } from "../src/ledger";
import type { Line } from "../src/ledger";
import { refuse } from "../src/refuse";
import type {
  CardRow,
  ChargebackRow,
  HoldRow,
  KeyedRow,
  LedgerEntryView,
  LedgerPost,
  LinkRow,
  PayoutRow,
  PointsEntry,
  ProgressRow,
  RefundRow,
  Store,
  Tx,
} from "../src/store";

/**
 * An in-memory Store with the database's guarantees that the rules rely on: one transaction at a
 * time (a mutex), all-or-nothing (a failed transaction leaves nothing), unique entry keys, every
 * ledger transaction balanced (as migration 0028's deferred trigger), and entries never changed.
 */
interface State {
  holds: HoldRow[];
  links: LinkRow[];
  customers: Map<string, string>;
  cards: CardRow[];
  refunds: RefundRow[];
  posts: LedgerPost[];
  points: PointsEntry[];
  progress: Map<string, ProgressRow>;
  chargebacks: ChargebackRow[];
  connect: Map<string, string>;
  payouts: PayoutRow[];
  keyed: Map<string, KeyedRow>;
  events: Envelope[];
  stripeEvents: Set<string>;
  queueEvents: Set<string>;
}

const empty = (): State => ({
  holds: [],
  links: [],
  customers: new Map(),
  cards: [],
  refunds: [],
  posts: [],
  points: [],
  progress: new Map(),
  chargebacks: [],
  connect: new Map(),
  payouts: [],
  keyed: new Map(),
  events: [],
  stripeEvents: new Set(),
  queueEvents: new Set(),
});

const copy = <T>(value: T): T => structuredClone(value);

/** Tx with plain answers: the fake has nothing to wait for. */
type SyncTx = {
  [K in keyof Tx]: (...args: Parameters<Tx[K]>) => Awaited<ReturnType<Tx[K]>>;
};

export function memoryStore() {
  let state = empty();
  let chain: Promise<unknown> = Promise.resolve();
  let failNext: string | undefined;

  const syncTxFor = (s: State): SyncTx => ({
    hold: (id) => copy(s.holds.find((h) => h.id === id)),
    holdsFor: (refType, refId) =>
      copy(
        s.holds
          .filter((h) => h.refType === refType && h.refId === refId)
          .sort((a, b) =>
            a.part === b.part ? +a.createdAt - +b.createdAt : a.part === "order" ? -1 : 1,
          ),
      ),
    holdByPaymentIntent: (pi) => copy(s.holds.find((h) => h.stripePaymentIntentId === pi)),
    openHoldCount: (userId) =>
      s.holds.filter((h) => h.userId === userId && h.status === "held").length,
    // As HOLDS_LAPSING_SQL: held authorisations by when they lapse, in (after, until], then id;
    // never a booking's PIN hold (charged off-session after its lapse, D-089 item 3).
    lapsingHolds: (after, until, lifeMs, limit) =>
      s.holds
        .filter(
          (h) =>
            h.status === "held" &&
            (h.kind === "link_auth" || (h.kind === "card" && h.refType === "order")),
        )
        .map((h) => ({ h, at: h.captureBefore?.getTime() ?? h.createdAt.getTime() + lifeMs }))
        .filter(({ at }) => at > +after && at <= +until)
        .sort((a, b) => a.at - b.at || (a.h.id < b.h.id ? -1 : a.h.id > b.h.id ? 1 : 0))
        .slice(0, limit)
        .map(({ h }) => copy(h)),
    insertHold(row) {
      if (s.holds.some((h) => h.id === row.id)) throw new Error("duplicate hold");
      if (
        s.holds.some(
          (h) =>
            h.refType === row.refType &&
            h.refId === row.refId &&
            h.part === row.part &&
            h.status !== "released",
        )
      ) {
        throw Object.assign(new Error("one live hold per part"), { code: "23505" });
      }
      s.holds.push(copy(row));
    },
    saveHold(row) {
      const i = s.holds.findIndex((h) => h.id === row.id);
      if (i < 0) throw new Error("no hold");
      s.holds[i] = copy(row);
    },

    linkFor: (refType, refId, part) =>
      copy(
        s.links
          .filter((l) => l.refType === refType && l.refId === refId && l.part === part)
          .sort((a, b) => +b.createdAt - +a.createdAt)[0],
      ),
    linkBySession: (id) => copy(s.links.find((l) => l.sessionId === id)),
    linkByPaymentIntent: (pi) => copy(s.links.find((l) => l.paymentIntentId === pi)),
    liveIntentLinks: (userId, now, madeBy) =>
      s.links
        .filter(
          (l) =>
            l.userId === userId &&
            l.paymentIntentId !== undefined &&
            l.status !== "paid" &&
            +l.expiresAt > +now &&
            +l.createdAt <= +madeBy,
        )
        .map((l) => copy(l)),
    closeLink(id, status) {
      const link = s.links.find((l) => l.id === id);
      if (link?.status !== "open") return false;
      link.status = status;
      return true;
    },
    countLinkFailure(id) {
      const link = s.links.find((l) => l.id === id);
      if (link?.status !== "open") return undefined;
      link.failedAttempts += 1;
      return link.failedAttempts;
    },
    // As LINKS_EXPIRED_SQL: ids after `from` first, then up to it (`id <= $2` sorts false first);
    // lowercase hex uuids compare as text in Postgres' uuid order.
    expiredIntentLinks: (before, from, limit) =>
      s.links
        .filter(
          (l) => l.status === "open" && l.paymentIntentId !== undefined && +l.expiresAt < +before,
        )
        .sort((a, b) => {
          const wrapped = Number(a.id <= from) - Number(b.id <= from);
          if (wrapped !== 0) return wrapped;
          return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
        })
        .slice(0, limit)
        .map((l) => copy(l)),
    insertLink(row) {
      s.links.push(copy(row));
    },
    saveLinkStatus(id, status) {
      const link = s.links.find((l) => l.id === id);
      if (link !== undefined) link.status = status;
    },

    customer: (userId) => s.customers.get(userId),
    userByCustomer: (customerId) => [...s.customers].find(([, c]) => c === customerId)?.[0],
    insertCustomer(userId, customerId) {
      if (!s.customers.has(userId)) s.customers.set(userId, customerId);
    },
    cards: (userId) =>
      copy(s.cards.filter((c) => c.userId === userId).sort((a, b) => +a.createdAt - +b.createdAt)),
    insertCard(row) {
      if (s.cards.some((c) => c.paymentMethodId === row.paymentMethodId)) return;
      s.cards.push(copy(row));
    },
    deleteCard(id) {
      s.cards = s.cards.filter((c) => c.id !== id);
    },
    setDefaultCard(userId, cardId) {
      for (const c of s.cards) if (c.userId === userId) c.isDefault = c.id === cardId;
    },
    eraseVault(userId) {
      s.cards = s.cards.filter((c) => c.userId !== userId);
      s.customers.delete(userId);
    },

    refundsFor: (refType, refId) =>
      copy(s.refunds.filter((r) => r.refType === refType && r.refId === refId)),
    photoRefundsSince(userId, since) {
      const rows = s.refunds.filter(
        (r) => r.userId === userId && r.reasonKind === "item_issue" && r.createdAt >= since,
      );
      return { count: rows.length, cents: rows.reduce((a, r) => a + r.amountCents, 0) };
    },
    insertRefund(row) {
      // refunds_once (0052): one refund per ref, reason, item and part, except a person's goodwill/other.
      const same = (r: typeof row) =>
        !["goodwill", "other"].includes(row.reasonKind) &&
        r.refType === row.refType &&
        r.refId === row.refId &&
        r.reasonKind === row.reasonKind &&
        (r.itemId ?? null) === (row.itemId ?? null) &&
        (r.part ?? null) === (row.part ?? null);
      if (s.refunds.some(same))
        throw Object.assign(new Error("one refund per ref, reason, item and part"), {
          code: "23505",
        });
      s.refunds.push(copy(row));
    },

    post(p) {
      if (s.posts.some((q) => q.entryKey === p.entryKey)) return false;
      if (!isBalanced(p.lines)) throw new Error("unbalanced transaction");
      s.posts.push(copy(p));
      return true;
    },
    linesOf: (entryKey) => copy(s.posts.find((p) => p.entryKey === entryKey)?.lines ?? []),
    ledger(filter, after, limit) {
      const userRefs =
        filter.userId === undefined
          ? undefined
          : new Set(s.holds.filter((h) => h.userId === filter.userId).map((h) => h.refId));
      const rows: (LedgerEntryView & { id: string })[] = [];
      s.posts.forEach((p, n) => {
        p.lines.forEach((l, i) => {
          // Entry ids in posting order, as the database's identity column gives them.
          rows.push({
            id: `${String(n).padStart(8, "0")}:${String(i).padStart(3, "0")}`,
            transactionId: p.id,
            kind: p.kind,
            account: l.account,
            amountCents: l.amountCents,
            refType: p.refType,
            refId: p.refId,
            createdAt: p.createdAt,
          });
        });
      });
      return copy(
        rows
          .filter(
            (r) =>
              (filter.account === undefined || r.account === filter.account) &&
              (filter.refType === undefined || r.refType === filter.refType) &&
              (filter.refId === undefined || r.refId === filter.refId) &&
              (filter.from === undefined || r.createdAt >= filter.from) &&
              (filter.to === undefined || r.createdAt <= filter.to) &&
              (userRefs === undefined || (r.refId !== undefined && userRefs.has(r.refId))),
          )
          .filter((r) => after === undefined || r.id > after)
          .slice(0, limit),
      );
    },
    balance(account, at) {
      return s.posts
        .filter((p) => at === undefined || p.createdAt <= at)
        .flatMap((p) => p.lines)
        .filter((l) => l.account === account)
        .reduce((a, l) => a + l.amountCents, 0);
    },
    vendorRefundCents(vendorId, from, to) {
      return s.posts
        .filter((p) => p.kind === "refund" && p.createdAt >= from && p.createdAt <= to)
        .flatMap((p) => p.lines)
        .filter((l) => l.account === `vendor_payable:${vendorId}`)
        .reduce((a, l) => a + l.amountCents, 0);
    },
    vendorsWithPayable(after, limit) {
      return [
        ...new Set(
          s.posts
            .flatMap((p) => p.lines)
            .filter((l) => l.account.startsWith("vendor_payable:"))
            .map((l) => l.account.slice("vendor_payable:".length)),
        ),
      ]
        .filter((v) => v > after)
        .sort()
        .slice(0, limit);
    },
    vendorPayableDue(vendorId, cutoff) {
      const account = `vendor_payable:${vendorId}`;
      let due = 0;
      for (const p of s.posts)
        for (const l of p.lines) {
          if (l.account !== account) continue;
          if (l.amountCents > 0 || p.createdAt <= cutoff) due -= l.amountCents;
        }
      return due;
    },

    insertPoints(entry) {
      if (s.points.some((p) => p.entryKey === entry.entryKey)) return false;
      s.points.push(copy(entry));
      return true;
    },
    pointsBalance(userId, now) {
      // Postgres rejects an extended-year ISO time ("+275760-...") as a timestamptz.
      if (!/^\d{4}-/.test(now.toISOString()))
        throw new Error("time zone displacement out of range");
      const mine = s.points.filter((p) => p.userId === userId);
      return {
        available: mine.filter((p) => p.availableAt <= now).reduce((a, p) => a + p.points, 0),
        arriving: mine.filter((p) => p.availableAt > now).reduce((a, p) => a + p.points, 0),
      };
    },
    pointsArriving(userId, now) {
      const byDay = new Map<number, number>();
      for (const e of s.points) {
        if (e.userId !== userId || e.availableAt <= now) continue;
        const at = +e.availableAt;
        byDay.set(at, (byDay.get(at) ?? 0) + e.points);
      }
      return [...byDay]
        .filter(([, points]) => points > 0)
        .sort(([a], [b]) => a - b)
        .slice(0, 50)
        .map(([at, points]) => ({ points, arrivesAt: new Date(at) }));
    },
    progress: (userId) => copy(s.progress.get(userId)),
    saveProgress(row) {
      s.progress.set(row.userId, copy(row));
    },
    inactiveWithPoints(before, limit) {
      return [...s.progress.values()]
        .filter((p) => p.lastCompletedAt !== undefined && p.lastCompletedAt < before)
        .map((p) => p.userId)
        .filter((u) => s.points.filter((e) => e.userId === u).reduce((a, e) => a + e.points, 0) > 0)
        .slice(0, limit);
    },

    chargeback: (id) => copy(s.chargebacks.find((c) => c.id === id)),
    chargebackByDispute: (id) => copy(s.chargebacks.find((c) => c.disputeId === id)),
    insertChargeback(row) {
      s.chargebacks.push(copy(row));
    },
    saveChargebackStatus(id, status, closedAt) {
      const c = s.chargebacks.find((x) => x.id === id);
      if (c !== undefined) {
        c.status = status;
        c.closedAt = closedAt;
      }
    },
    openChargebackCents(vendorId) {
      return s.chargebacks
        .filter(
          (c) =>
            c.vendorId === vendorId && (c.status === "open" || c.status === "evidence_submitted"),
        )
        .reduce((a, c) => a + c.amountCents, 0);
    },

    connectAccount: (vendorId) => s.connect.get(vendorId),
    vendorByConnectAccount: (accountId) =>
      [...s.connect].find(([, account]) => account === accountId)?.[0],
    insertConnectAccount(vendorId, accountId) {
      if (!s.connect.has(vendorId)) s.connect.set(vendorId, accountId);
    },
    payouts(vendorId, filter, after, limit) {
      return copy(
        s.payouts
          .filter(
            (p) =>
              p.vendorId === vendorId &&
              (filter.statuses === undefined || filter.statuses.includes(p.status)) &&
              (filter.from === undefined || p.periodTo >= filter.from) &&
              (filter.to === undefined || p.periodFrom <= filter.to),
          )
          .sort((a, b) => (a.id < b.id ? 1 : -1))
          .filter((p) => after === undefined || p.id < after)
          .slice(0, limit),
      );
    },
    payoutFor: (vendorId, from, to) =>
      copy(
        s.payouts.find(
          (p) => p.vendorId === vendorId && p.periodFrom === from && p.periodTo === to,
        ),
      ),
    insertPayout(row) {
      s.payouts.push(copy(row));
    },
    savePayout(row) {
      const i = s.payouts.findIndex((p) => p.id === row.id);
      s.payouts[i] = copy(row);
    },
    vendorSales: (vendorId, from, to) =>
      copy(
        s.holds.filter(
          (h) =>
            h.vendorId === vendorId &&
            h.status === "captured" &&
            h.capturedAt !== undefined &&
            h.capturedAt >= from &&
            h.capturedAt <= to,
        ),
      ),

    lockKey() {
      // The mutex already serialises transactions.
    },
    keyed: (method, key) => copy(s.keyed.get(`${method}\u0000${key}`)),
    putKeyed(method, key, row) {
      const k = `${method}\u0000${key}`;
      if (s.keyed.has(k)) throw refuse("IDEMPOTENCY_KEY_REUSED");
      s.keyed.set(k, copy(row));
    },

    writeEvent(envelope) {
      s.events.push(copy(envelope));
    },
    recordStripeEvent(eventId) {
      if (s.stripeEvents.has(eventId)) return false;
      s.stripeEvents.add(eventId);
      return true;
    },
    recordEvent(eventId) {
      if (s.queueEvents.has(eventId)) return false;
      s.queueEvents.add(eventId);
      return true;
    },
  });

  /** The async Tx over the synchronous one: each call answers on a later microtask, as a database would. */
  const txFor = (s: State): Tx => {
    const methods = syncTxFor(s) as unknown as Record<string, (...args: unknown[]) => unknown>;
    return Object.fromEntries(
      Object.entries(methods).map(([name, method]) => [
        name,
        (...args: unknown[]) => Promise.resolve().then(() => method(...args)),
      ]),
    ) as unknown as Tx;
  };

  const store: Store = {
    tx<T>(_actor: unknown, work: (tx: Tx) => Promise<T>): Promise<T> {
      const run = chain.then(async () => {
        if (failNext !== undefined) {
          const reason = failNext;
          failNext = undefined;
          throw new Error(reason);
        }
        const draft = copy(state);
        const result = await work(txFor(draft));
        state = draft;
        return result;
      });
      chain = run.catch(() => undefined);
      return run;
    },
  };

  return {
    store,
    /** The next transaction fails before doing anything (a lost database). */
    failNextTx(reason = "database down") {
      failNext = reason;
    },
    get state(): State {
      return state;
    },
    /** Every posted line, for balance checks. */
    allLines(): Line[] {
      return state.posts.flatMap((p) => p.lines);
    },
    balanceOf(account: string): number {
      return state.posts
        .flatMap((p) => p.lines)
        .filter((l) => l.account === account)
        .reduce((a, l) => a + l.amountCents, 0);
    },
    eventsOf(type: string): Envelope[] {
      return state.events.filter((e) => e.type === type);
    },
    seed: {
      card(row: CardRow, customerId: string) {
        state.customers.set(row.userId, customerId);
        state.cards.push(copy(row));
      },
      points(entry: PointsEntry) {
        state.points.push(copy(entry));
      },
      connect(vendorId: string, accountId: string) {
        state.connect.set(vendorId, accountId);
      },
    },
  };
}

export type MemoryStore = ReturnType<typeof memoryStore>;
export type { RefType };
