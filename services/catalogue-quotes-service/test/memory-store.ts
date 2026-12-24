import type { Envelope } from "@heydovo/contracts";

import { refuse } from "../src/refuse";
import { tokenize } from "../src/search";
import type {
  Actor,
  Entity,
  KeyedRow,
  ListFilter,
  ProductRow,
  QuoteRow,
  ServiceRow,
  Store,
  Tx,
} from "../src/store";

/**
 * An in-memory Store for the logic tests: the same plain reads and writes as src/db.ts, whose SQL
 * (full-text in English and French, pgvector, RLS) runs against Postgres in
 * infra/db/tests/27_catalogue.sql (closed accounts: 50_catalogue_closed_users.sql). Here "full text" is a word match counted per listing (a
 * stemmed or French match is pgTAP's to prove), and visibility follows the RLS policies: active
 * listings of approved vendors for everyone, all of an approved vendor's own, everything for the
 * system; quotes only for their user, their approved vendor or the system; that an account is
 * closed only for its own user or the system. A transaction that
 * throws leaves nothing behind, as a rollback would.
 */
export interface MemoryState {
  products: ProductRow[];
  services: ServiceRow[];
  quotes: QuoteRow[];
  vendors: Map<string, { kind: string; status: string; at: number }>;
  closedUsers: Map<string, number>;
  synonyms: Map<string, string[]>;
  weights: Map<string, { version: number; weights: unknown; emergencyWeights?: unknown }>;
  embeddings: Map<string, { model: string; vector: number[] }>;
  jobs: {
    id: string;
    entity: Entity;
    entityId: string;
    requestedAt: number;
    nextAt: number;
    attempts: number;
  }[];
  keyed: Map<
    string,
    KeyedRow & { userId?: string | undefined; vendorId?: string | undefined; at: number }
  >;
  events: Envelope[];
  seen: Map<string, number>;
}

type SyncTx = {
  [K in keyof Tx]: (...args: Parameters<Tx[K]>) => Awaited<ReturnType<Tx[K]>>;
};

const approved = (s: MemoryState, vendorId: string) =>
  s.vendors.get(vendorId)?.status === "approved";

function visible(
  s: MemoryState,
  actor: Actor,
  row: { vendorId: string; active: boolean },
): boolean {
  if (actor.kind === "system") return true;
  if (actor.kind === "vendor" && actor.vendorId === row.vendorId && actor.status === "approved") {
    return true;
  }
  return row.active && approved(s, row.vendorId);
}

const quoteVisible = (actor: Actor, q: QuoteRow) =>
  actor.kind === "system" ||
  (actor.kind === "user" && actor.userId !== undefined && actor.userId === q.userId) ||
  (actor.kind === "vendor" && actor.vendorId === q.vendorId && actor.status === "approved");

const words = (...parts: (string | undefined)[]) =>
  tokenize(
    parts
      .filter((p) => p !== undefined)
      .join(" ")
      .replaceAll("_", " "),
  );

/** Terms of the websearch text (`a or "b c"`), each phrase as its words joined by a space. */
const termsOf = (text: string) =>
  text
    .split(" or ")
    .map((t) => t.replaceAll('"', "").trim())
    .filter((t) => t !== "");

function textScore(haystack: string[], terms: string[]): number {
  const joined = ` ${haystack.join(" ")} `;
  return terms.filter((t) => joined.includes(` ${t} `)).length;
}

const cosine = (a: readonly number[], b: readonly number[]) => {
  let dot = 0;
  let na = 0;
  let nb = 0;
  a.forEach((x, i) => {
    const y = b[i] ?? 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  });
  return 1 - dot / Math.sqrt(na * nb);
};

const page = <T extends { updatedAt: Date; id: string }>(
  rows: T[],
  filter: ListFilter,
  after: { updatedAt: Date; id: string } | undefined,
  limit: number,
) =>
  rows
    .filter((r) => filter.from === undefined || r.updatedAt >= filter.from)
    .filter((r) => filter.to === undefined || r.updatedAt < filter.to)
    .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime() || (a.id < b.id ? 1 : -1))
    .filter(
      (r) =>
        after === undefined ||
        r.updatedAt < after.updatedAt ||
        (r.updatedAt.getTime() === after.updatedAt.getTime() && r.id < after.id),
    )
    .slice(0, limit);

export function createMemoryStore(now: () => number) {
  let state: MemoryState = {
    products: [],
    services: [],
    quotes: [],
    vendors: new Map(),
    closedUsers: new Map(),
    synonyms: new Map(),
    weights: new Map(),
    embeddings: new Map(),
    jobs: [],
    keyed: new Map(),
    events: [],
    seen: new Map(),
  };
  const actors: Actor[] = [];
  const clone = (s: MemoryState): MemoryState => structuredClone(s);
  const copy = <T>(value: T): T => structuredClone(value);

  const syncTx = (s: MemoryState, actor: Actor): SyncTx => ({
    synonyms: (keys) => {
      const out = new Map<string, string[]>();
      for (const key of keys) {
        const found = s.synonyms.get(key);
        if (found !== undefined) out.set(key, [...found]);
      }
      return out;
    },
    weights: (category) => copy(s.weights.get(category)),

    searchProductsText: (locationIds, text, limit) => {
      const terms = termsOf(text);
      return s.products
        .filter((p) => p.active && p.inStock && approved(s, p.vendorId))
        .filter((p) => visible(s, actor, p) && locationIds.includes(p.locationId))
        .map((p) => ({
          id: p.id,
          score: textScore(words(p.name, p.brand, p.category, p.description), terms),
        }))
        .filter((r) => r.score > 0)
        .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1))
        .slice(0, limit)
        .map((r) => r.id);
    },
    searchProductsVector: (locationIds, model, vector, limit) =>
      s.products
        .filter((p) => p.active && p.inStock && approved(s, p.vendorId))
        .filter((p) => visible(s, actor, p) && locationIds.includes(p.locationId))
        .map((p) => ({ id: p.id, e: s.embeddings.get(`product:${p.id}`) }))
        .filter((r) => r.e?.model === model && r.e.vector.length === vector.length)
        .map((r) => ({ id: r.id, d: cosine(r.e?.vector ?? [], vector) }))
        .sort((a, b) => a.d - b.d || (a.id < b.id ? -1 : 1))
        .slice(0, limit)
        .map((r) => r.id),
    searchServicesText: (vendorIds, category, text, limit) => {
      const terms = termsOf(text);
      return s.services
        .filter((v) => v.active && approved(s, v.vendorId) && visible(s, actor, v))
        .filter((v) => vendorIds.includes(v.vendorId))
        .filter((v) => category === undefined || v.category === category)
        .map((v) => ({
          id: v.id,
          score: textScore(words(v.name, v.category, v.description), terms),
        }))
        .filter((r) => r.score > 0)
        .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1))
        .slice(0, limit)
        .map((r) => r.id);
    },
    searchServicesVector: (vendorIds, category, model, vector, limit) =>
      s.services
        .filter((v) => v.active && approved(s, v.vendorId) && visible(s, actor, v))
        .filter((v) => vendorIds.includes(v.vendorId))
        .filter((v) => category === undefined || v.category === category)
        .map((v) => ({ id: v.id, e: s.embeddings.get(`service:${v.id}`) }))
        .filter((r) => r.e?.model === model && r.e.vector.length === vector.length)
        .map((r) => ({ id: r.id, d: cosine(r.e?.vector ?? [], vector) }))
        .sort((a, b) => a.d - b.d || (a.id < b.id ? -1 : 1))
        .slice(0, limit)
        .map((r) => r.id),

    products: (ids) => copy(s.products.filter((p) => ids.includes(p.id) && visible(s, actor, p))),
    product: (id) => copy(s.products.find((p) => p.id === id && visible(s, actor, p))),
    insertProduct: (row) => {
      if (actor.kind !== "vendor" || actor.vendorId !== row.vendorId) throw rls();
      s.products.push(copy(row));
    },
    saveProduct: (row) => {
      s.products = s.products.map((p) => (p.id === row.id ? copy(row) : p));
    },
    services: (ids) => copy(s.services.filter((v) => ids.includes(v.id) && visible(s, actor, v))),
    service: (id) => copy(s.services.find((v) => v.id === id && visible(s, actor, v))),
    insertService: (row) => {
      if (actor.kind !== "vendor" || actor.vendorId !== row.vendorId) throw rls();
      s.services.push(copy(row));
    },
    saveService: (row) => {
      s.services = s.services.map((v) => (v.id === row.id ? copy(row) : v));
    },
    listProducts: (vendorId, filter, after, limit) =>
      copy(
        page(
          s.products
            .filter((p) => p.vendorId === vendorId && visible(s, actor, p))
            .filter((p) => filter.locationId === undefined || p.locationId === filter.locationId)
            .filter((p) => filter.locationIds?.includes(p.locationId) ?? true)
            .filter(
              (p) =>
                filter.status === undefined ||
                (filter.status.includes("active") && p.active && p.inStock) ||
                (filter.status.includes("inactive") && !p.active) ||
                (filter.status.includes("out_of_stock") && p.active && !p.inStock),
            ),
          filter,
          after,
          limit,
        ),
      ),
    listServices: (vendorId, filter, after, limit) =>
      copy(
        page(
          s.services
            .filter((v) => v.vendorId === vendorId && visible(s, actor, v))
            .filter(
              (v) =>
                filter.status === undefined ||
                (filter.status.includes("active") && v.active) ||
                (filter.status.includes("inactive") && !v.active),
            ),
          filter,
          after,
          limit,
        ),
      ),

    vendorStatus: (vendorId) => s.vendors.get(vendorId)?.status as never,
    setVendorStatus: (vendorId, kind, status, at) => {
      const held = s.vendors.get(vendorId);
      const tie = held?.at === at.getTime() && status !== "approved";
      if (held !== undefined && held.at >= at.getTime() && !tie) return;
      s.vendors.set(vendorId, { kind, status, at: at.getTime() });
    },

    quote: (id) => copy(s.quotes.find((q) => q.id === id && quoteVisible(actor, q))),
    insertQuote: (row) => {
      if (actor.kind !== "user" || actor.userId !== row.userId) throw rls();
      s.quotes.push(copy(row));
    },
    saveQuote: (row) => {
      s.quotes = s.quotes.map((q) => (q.id === row.id && quoteVisible(actor, q) ? copy(row) : q));
    },
    expiredQuotes: (at, limit) =>
      copy(
        s.quotes
          .filter((q) => q.status === "quoted" && q.validUntil !== undefined && q.validUntil < at)
          .slice(0, limit),
      ),
    closeUser: (userId, closedAt) => {
      if (actor.kind !== "system") throw rls();
      if (!s.closedUsers.has(userId)) s.closedUsers.set(userId, closedAt.getTime());
    },
    userClosed: (userId) =>
      s.closedUsers.has(userId) &&
      (actor.kind === "system" || (actor.kind === "user" && actor.userId === userId)),
    eraseUserQuotes: (userId, at) => erase(s, (q) => q.userId === userId, at),
    eraseOldQuotes: (before, at) => erase(s, (q) => q.createdAt < before, at),

    enqueueEmbedding: (job) => {
      s.jobs.push({
        ...job,
        requestedAt: job.requestedAt.getTime(),
        nextAt: job.requestedAt.getTime(),
        attempts: 0,
      });
    },
    dropSupersededJobs: () => {
      const before = s.jobs.length;
      s.jobs = s.jobs.filter(
        (j, i) =>
          !s.jobs.some(
            (n, k) =>
              n.entity === j.entity &&
              n.entityId === j.entityId &&
              (n.requestedAt > j.requestedAt || (n.requestedAt === j.requestedAt && k > i)),
          ),
      );
      return before - s.jobs.length;
    },
    claimEmbeddingJobs: (at, tries, limit) => {
      const due = s.jobs
        .filter((j) => j.nextAt <= at.getTime() && j.attempts < tries)
        .sort((a, b) => a.nextAt - b.nextAt)
        .slice(0, limit);
      for (const j of due) {
        j.nextAt = at.getTime() + 10 * 60_000 * 4 ** j.attempts;
        j.attempts += 1;
      }
      return due.map((j) => ({
        entity: j.entity,
        entityId: j.entityId,
        requestedAt: new Date(j.requestedAt),
        attempts: j.attempts,
      }));
    },
    embeddingText: (entity, id) => {
      if (entity === "product") {
        const p = s.products.find((r) => r.id === id && r.active);
        return p === undefined
          ? undefined
          : [p.name, p.brand, p.sizeLabel, p.category, p.description].filter(Boolean).join(". ");
      }
      const v = s.services.find((r) => r.id === id && r.active);
      return v === undefined
        ? undefined
        : [v.name, v.category, v.description].filter(Boolean).join(". ");
    },
    putEmbedding: (entity, id, model, vector) => {
      s.embeddings.set(`${entity}:${id}`, { model, vector: [...vector] });
    },
    finishEmbeddingJobs: (entity, id, requestedAt) => {
      s.jobs = s.jobs.filter(
        (j) =>
          !(j.entity === entity && j.entityId === id && j.requestedAt <= requestedAt.getTime()),
      );
    },

    lockKey: () => undefined,
    keyed: (method, key) => {
      const row = s.keyed.get(`${method}:${key}`);
      return row === undefined
        ? undefined
        : { requestHash: row.requestHash, response: copy(row.response) };
    },
    putKeyed: (method, key, owner, row) => {
      if (s.keyed.has(`${method}:${key}`)) throw refuse("IDEMPOTENCY_KEY_REUSED");
      s.keyed.set(`${method}:${key}`, {
        ...copy(row),
        userId: owner.userId,
        vendorId: owner.vendorId,
        at: now(),
      });
    },
    keyedSince: (method, vendorId, after) =>
      [...s.keyed].filter(
        ([k, row]) =>
          k.startsWith(`${method}:`) && row.vendorId === vendorId && row.at > after.getTime(),
      ).length,
    pruneKeyed: (before) => {
      const n = s.keyed.size;
      for (const [k, v] of s.keyed) if (v.at < before.getTime()) s.keyed.delete(k);
      return n - s.keyed.size;
    },
    deleteUserKeyed: (userId) => {
      const n = s.keyed.size;
      for (const [k, v] of s.keyed) if (v.userId === userId) s.keyed.delete(k);
      return n - s.keyed.size;
    },

    writeEvent: (envelope) => {
      s.events.push(copy(envelope));
    },
    recordEvent: (eventId) => {
      if (s.seen.has(eventId)) return false;
      s.seen.set(eventId, now());
      return true;
    },
    pruneEvents: (before) => {
      const n = s.seen.size;
      for (const [k, at] of s.seen) if (at < before.getTime()) s.seen.delete(k);
      return n - s.seen.size;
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
    /** Changes the state directly, as a fixture (no RLS, no events). */
    seed(change: (s: MemoryState) => void) {
      change(state);
    },
  };
}

/** An RLS refusal as Postgres reports it. */
const rls = () => Object.assign(new Error("row-level security"), { code: "42501" });

function erase(s: MemoryState, match: (q: QuoteRow) => boolean, at: Date): number {
  let n = 0;
  s.quotes = s.quotes.map((q) => {
    if (q.erasedAt !== undefined || !match(q)) return q;
    n += 1;
    const { description: _words, vendorNote: _note, ...rest } = q;
    const open = q.status === "requested" || q.status === "quoted";
    return {
      ...rest,
      photoKeys: [],
      erasedAt: at,
      ...(open ? { status: "expired" as const, decidedAt: at } : {}),
    };
  });
  return n;
}
