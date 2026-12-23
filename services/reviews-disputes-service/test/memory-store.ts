import type { Envelope } from "@heydovo/contracts";

import { refuse } from "../src/refuse";
import type {
  Actor,
  ChargebackRow,
  DisputeRow,
  KeyedRow,
  KeyOwner,
  MessageRow,
  RefRow,
  ReviewRow,
  Store,
  Tx,
} from "../src/store";

/**
 * An in-memory Store for the logic tests: the same plain reads and writes as src/db.ts (whose SQL
 * runs against Postgres in infra/db/tests/30_reviews.sql). A transaction that throws leaves
 * nothing behind, as a rollback would. Visibility follows the RLS policies in outline: a user
 * sees only their own refs; a vendor only its own reviews and disputes. Transactions run one at a
 * time, so a transaction lock (`lockKey`) is held for the whole transaction, as in Postgres.
 */
export interface MemoryState {
  refs: RefRow[];
  reviews: ReviewRow[];
  disputes: DisputeRow[];
  messages: MessageRow[];
  chargebacks: ChargebackRow[];
  retained: { key: string; disputeId: string }[];
  erasures: { userId: string; requestedAt: Date; completedAt?: Date | undefined }[];
  keyed: Map<string, KeyedRow & KeyOwner & { at: number }>;
  events: Envelope[];
  seen: Set<string>;
}

const open = (d: DisputeRow) => d.status !== "resolved" && d.status !== "rejected";

export function createMemoryStore(now: () => number) {
  let state: MemoryState = {
    refs: [],
    reviews: [],
    disputes: [],
    messages: [],
    chargebacks: [],
    retained: [],
    erasures: [],
    keyed: new Map(),
    events: [],
    seen: new Set(),
  };
  const actors: Actor[] = [];
  const clone = (s: MemoryState): MemoryState => ({
    ...structuredClone({ ...s, keyed: undefined, seen: undefined }),
    keyed: new Map(s.keyed),
    seen: new Set(s.seen),
  });

  function txFor(s: MemoryState, actor: Actor): Tx {
    const seesRef = (r: RefRow) =>
      actor.kind === "system" || (actor.kind === "user" && r.userId === actor.userId);
    const seesVendorRow = (row: { vendorId: string; userId?: string | undefined }) =>
      actor.kind === "system" ||
      actor.kind === "staff" ||
      (actor.kind === "user" && row.userId === actor.userId) ||
      (actor.kind === "vendor" && row.vendorId === actor.vendorId);
    const copy = <T>(row: T | undefined): T | undefined =>
      row === undefined ? undefined : structuredClone(row);
    const tx: Tx = {
      ref: (refType, refId) =>
        Promise.resolve(
          copy(s.refs.find((r) => r.refType === refType && r.refId === refId && seesRef(r))),
        ),
      upsertRef(row) {
        if (!s.refs.some((r) => r.refType === row.refType && r.refId === row.refId)) {
          s.refs.push(structuredClone(row));
        }
        return Promise.resolve();
      },
      markRef(refType, refId, at) {
        const r = s.refs.find((x) => x.refType === refType && x.refId === refId);
        if (r !== undefined) {
          r.fulfilledAt ??= at.fulfilledAt;
          r.completedAt ??= at.completedAt;
        }
        return Promise.resolve();
      },

      reviewByRef: (refType, refId) =>
        // The unique (ref_type, ref_id) holds whoever can see the row.
        Promise.resolve(copy(s.reviews.find((r) => r.refType === refType && r.refId === refId))),
      review: (id) =>
        Promise.resolve(
          copy(
            s.reviews.find((r) => r.id === id && (seesVendorRow(r) || r.status === "published")),
          ),
        ),
      insertReview(row) {
        if (s.reviews.some((r) => r.refType === row.refType && r.refId === row.refId)) {
          throw refuse("CONFLICT");
        }
        s.reviews.push(structuredClone(row));
        return Promise.resolve();
      },
      saveReview(row) {
        const i = s.reviews.findIndex((r) => r.id === row.id);
        s.reviews[i] = structuredClone(row);
        return Promise.resolve();
      },
      vendorReviews(q) {
        const rows = s.reviews
          .filter((r) => r.vendorId === q.vendorId && seesVendorRow(r))
          .filter((r) => q.statuses === undefined || q.statuses.includes(r.status))
          .filter((r) => q.from === undefined || r.createdAt >= q.from)
          .filter((r) => q.to === undefined || r.createdAt < q.to)
          .sort((a, b) =>
            a.createdAt.getTime() === b.createdAt.getTime()
              ? b.id.localeCompare(a.id)
              : b.createdAt.getTime() - a.createdAt.getTime(),
          )
          .filter(
            (r) =>
              q.after === undefined ||
              r.createdAt < q.after.createdAt ||
              (r.createdAt.getTime() === q.after.createdAt.getTime() && r.id < q.after.id),
          )
          .slice(0, q.limit)
          .map((r) => structuredClone(r));
        return Promise.resolve(rows);
      },

      disputeByRef: (refType, refId) =>
        Promise.resolve(copy(s.disputes.find((d) => d.refType === refType && d.refId === refId))),
      dispute: (id) =>
        Promise.resolve(copy(s.disputes.find((d) => d.id === id && seesVendorRow(d)))),
      insertDispute(row) {
        if (s.disputes.some((d) => d.refType === row.refType && d.refId === row.refId)) {
          throw refuse("CONFLICT");
        }
        s.disputes.push(structuredClone(row));
        return Promise.resolve();
      },
      saveDispute(row) {
        // The table's check on refund_cents.
        if ((row.refundCents ?? 0) > 100_000_000) {
          throw Object.assign(new Error("check"), { code: "23514" });
        }
        const i = s.disputes.findIndex((d) => d.id === row.id);
        s.disputes[i] = structuredClone(row);
        return Promise.resolve();
      },
      insertMessage(row) {
        s.messages.push(structuredClone(row));
        return Promise.resolve();
      },
      messages: (disputeId) =>
        Promise.resolve(structuredClone(s.messages.filter((m) => m.disputeId === disputeId))),
      vendorLapsed: (at) =>
        Promise.resolve(
          structuredClone(
            s.disputes.filter(
              (d) =>
                d.status === "awaiting_vendor" &&
                d.vendorLapsedAt === undefined &&
                d.vendorDueAt <= at,
            ),
          ),
        ),
      slaOverdue: (at) =>
        Promise.resolve(
          structuredClone(
            s.disputes.filter((d) => open(d) && d.slaFlaggedAt === undefined && d.slaDueAt <= at),
          ),
        ),
      evidenceDue: (before, erasedBefore) =>
        Promise.resolve(
          structuredClone(
            s.disputes
              .filter(
                (d) =>
                  d.resolvedAt !== undefined &&
                  d.evidenceErasedAt === undefined &&
                  (d.resolvedAt < before ||
                    (d.userId === undefined && d.resolvedAt < erasedBefore)) &&
                  !s.chargebacks.some(
                    (c) =>
                      c.closedAt === undefined && c.refType === d.refType && c.refId === d.refId,
                  ),
              )
              .slice(0, 100),
          ),
        ),
      retainedKeys: (ids) =>
        Promise.resolve(
          s.retained
            .filter((r) => ids.includes(r.disputeId))
            .map((r) => r.key)
            .sort(),
        ),
      markEvidenceErased(ids, at) {
        for (const d of s.disputes) {
          if (!ids.includes(d.id)) continue;
          d.evidenceKeys = [];
          d.evidenceErasedAt = at;
          for (const m of s.messages) if (m.disputeId === d.id) m.evidenceKeys = [];
        }
        s.retained = s.retained.filter((r) => !ids.includes(r.disputeId));
        return Promise.resolve();
      },

      chargeback: (caseId) => Promise.resolve(copy(s.chargebacks.find((c) => c.caseId === caseId))),
      insertChargeback(row) {
        s.chargebacks.push(structuredClone(row));
        return Promise.resolve();
      },
      closeChargeback(caseId, outcome, at) {
        const c = s.chargebacks.find((x) => x.caseId === caseId);
        if (c !== undefined && c.closedAt === undefined) {
          c.closedAt = at;
          c.outcome = outcome;
        }
        return Promise.resolve();
      },

      userHeld: (userId) =>
        Promise.resolve(
          s.disputes.some((d) => d.userId === userId && open(d)) ||
            s.chargebacks.some((c) => c.userId === userId && c.closedAt === undefined),
        ),
      userEvidence(userId, closedBefore) {
        const mine = s.disputes.filter(
          (d) =>
            d.userId === userId &&
            d.evidenceErasedAt === undefined &&
            d.resolvedAt !== undefined &&
            d.resolvedAt < closedBefore,
        );
        const keys = mine.flatMap((d) => [
          ...d.evidenceKeys,
          ...s.messages.filter((m) => m.disputeId === d.id).flatMap((m) => m.evidenceKeys),
        ]);
        return Promise.resolve({ disputeIds: mine.map((d) => d.id), keys });
      },
      anonymiseUser(userId) {
        for (const r of s.reviews) {
          if (r.userId !== userId) continue;
          r.userId = undefined;
          if (r.status === "hidden") r.text = undefined;
        }
        for (const r of s.refs) if (r.userId === userId) r.userId = undefined;
        const ids = new Set(s.disputes.filter((d) => d.userId === userId).map((d) => d.id));
        const kept = new Set(
          s.disputes
            .filter((d) => ids.has(d.id) && d.evidenceErasedAt === undefined)
            .map((d) => d.id),
        );
        for (const m of s.messages) {
          if (!kept.has(m.disputeId)) continue;
          for (const k of m.evidenceKeys) {
            if (!s.retained.some((r) => r.key === k)) {
              s.retained.push({ key: k, disputeId: m.disputeId });
            }
          }
        }
        s.messages = s.messages.filter((m) => !ids.has(m.disputeId));
        for (const d of s.disputes) {
          if (!ids.has(d.id)) continue;
          d.userId = undefined;
          d.description = undefined;
          d.resolutionNote = undefined;
        }
        for (const c of s.chargebacks) if (c.userId === userId) c.userId = undefined;
        for (const [k, v] of s.keyed) if (v.userId === userId) s.keyed.delete(k);
        s.events = s.events.filter(
          (e) =>
            !(e.actor.kind === "user" && e.actor.id === userId) &&
            (e.data as { userId?: string }).userId !== userId,
        );
        return Promise.resolve();
      },
      userErased: (userId) =>
        Promise.resolve(s.erasures.some((e) => e.userId === userId && e.completedAt !== undefined)),
      requestErasure(userId, at) {
        if (!s.erasures.some((e) => e.userId === userId))
          s.erasures.push({ userId, requestedAt: at });
        return Promise.resolve();
      },
      completeErasure(userId, at) {
        const e = s.erasures.find((x) => x.userId === userId);
        if (e !== undefined) e.completedAt ??= at;
        return Promise.resolve();
      },
      pendingErasures: () =>
        Promise.resolve(
          s.erasures
            .filter((e) => e.completedAt === undefined)
            .map((e) => e.userId)
            .slice(0, 100),
        ),
      purgeKeyed(before) {
        let n = 0;
        for (const [k, v] of s.keyed) {
          if (v.at < before.getTime()) {
            s.keyed.delete(k);
            n += 1;
          }
        }
        return Promise.resolve(n);
      },

      lockKey: () => Promise.resolve(),
      keyed(method, key) {
        const row = s.keyed.get(`${method}\u0000${key}`);
        if (row === undefined) return Promise.resolve(undefined);
        const mine =
          actor.kind === "system" ||
          (actor.kind === "user" && row.userId === actor.userId) ||
          (actor.kind === "vendor" && row.vendorId === actor.vendorId) ||
          (actor.kind === "staff" && row.userId === undefined && row.vendorId === undefined);
        return Promise.resolve(
          mine
            ? { requestHash: row.requestHash, response: structuredClone(row.response) }
            : undefined,
        );
      },
      putKeyed(method, key, owner, row) {
        const id = `${method}\u0000${key}`;
        if (s.keyed.has(id)) throw refuse("IDEMPOTENCY_KEY_REUSED");
        s.keyed.set(id, { ...row, ...owner, at: now() });
        return Promise.resolve();
      },

      writeEvent(envelope) {
        s.events.push(structuredClone(envelope));
        return Promise.resolve();
      },
      recordEvent(eventId) {
        if (s.seen.has(eventId)) return Promise.resolve(false);
        s.seen.add(eventId);
        return Promise.resolve(true);
      },
    };
    return tx;
  }

  let queue: Promise<unknown> = Promise.resolve();
  const store: Store = {
    tx(actor, work) {
      const run = queue.then(async () => {
        actors.push(actor);
        const draft = clone(state);
        const result = await work(txFor(draft, actor));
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
    get state() {
      return state;
    },
  };
}
