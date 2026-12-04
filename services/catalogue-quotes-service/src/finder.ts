import type { catalogueQuotesMethods } from "@heydovo/contracts";
import { RankingWeights } from "@heydovo/contracts";
import type { z } from "zod";

import { livePrice } from "./catalogue";
import { SYSTEM, userActor } from "./deps";
import type { Deps } from "./deps";
import type { Logger } from "./lib/logger";
import { DEFAULT_WEIGHTS, EMERGENCY_WEIGHTS, rank } from "./ranking";
import type { Candidate } from "./ranking";
import { refuse } from "./refuse";
import { expandTerms, lookupKeys, rrf, tokenize, websearchText } from "./search";
import type { Tx } from "./store";

/**
 * Search and ranking (docs/ALGORITHMS.md §1, §2):
 * 1. Filter: vendor-service's `listCandidates` (approved, serving the point, the fulfilment, open
 *    or with a slot), nearest first; the 20 nearest are the shortlist.
 * 2. Match: full text (English, French, synonyms) and, with an embedder, the query's embedding,
 *    merged with Reciprocal Rank Fusion, over the shortlist's listings only, as an anonymous
 *    customer (RLS: active listings of approved vendors), the query itself filtering on approved
 *    vendors too.
 * 3. Rank: one listing per store (its best match), the vendor's profile for its name, rating and
 *    reliability (vendor-service `getVendor`), the weights of the category, §1's score.
 * Vendor-written text (names) leaves here as data; the agent wraps it as untrusted (contract).
 *
 * shortcut: travel time stands at straight-line distance: Mapbox is the provider (D-104 item 6), but
 * D-103 and docs/ENV.md let only user-service call it (owner question, docs/PENDING.md); no
 * courier quote is asked (delivery-service's `quote` needs the drop-off address, which this
 * search does not receive: owner question), so delivery fee and ETA are left out for products;
 * familiarity needs the user (not in the contract's input) and counts for no one.
 */

type M = typeof catalogueQuotesMethods;
type In<K extends keyof M> = z.output<M[K]["input"]>;
type Out<K extends keyof M> = z.input<M[K]["output"]>;

const SHORTLIST = 20;
const MATCHES = 50;
/** Stores whose profile is read and that are ranked. */
const RANKED = 10;
const ANONYMOUS = userActor();

/** The query's embedding, or undefined (no embedder, or it failed: full text only). */
async function embedQuery(deps: Deps, words: string[], log: Logger) {
  if (deps.embedder === undefined || words.length === 0) return undefined;
  try {
    return { model: deps.embedder.model, vector: await deps.embedder.embed(words.join(" "), log) };
  } catch (error) {
    log.warn("query_embedding_failed", {
      errorType: error instanceof Error ? error.name : typeof error,
    });
    return undefined;
  }
}

async function weightsFor(tx: Tx, category: string | undefined, emergency: boolean) {
  const row = category === undefined ? undefined : await tx.weights(category);
  const parse = (value: unknown) => {
    const parsed = RankingWeights.safeParse(value);
    return parsed.success ? parsed.data : undefined;
  };
  if (emergency) return parse(row?.emergencyWeights) ?? EMERGENCY_WEIGHTS;
  return parse(row?.weights) ?? DEFAULT_WEIGHTS;
}

async function termsOf(tx: Tx, words: string[]): Promise<string> {
  const synonyms = await tx.synonyms(lookupKeys(words));
  return websearchText(expandTerms(words, synonyms));
}

/** The profiles of these vendors that could be read and are approved; the rest are left out. */
async function profiles(deps: Deps, vendorIds: string[], correlationId: string, log: Logger) {
  const out = new Map<string, Awaited<ReturnType<Deps["vendors"]["getVendor"]>>>();
  await Promise.all(
    vendorIds.map(async (vendorId) => {
      try {
        const profile = await deps.vendors.getVendor({ vendorId }, { correlationId });
        if (profile.status === "approved") out.set(vendorId, profile);
      } catch (error) {
        log.warn("vendor_profile_unread", {
          errorType: error instanceof Error ? error.name : typeof error,
        });
      }
    }),
  );
  return out;
}

const ratingOf = (p: { ratingAvg?: number | undefined; ratingCount: number }) =>
  p.ratingAvg === undefined || p.ratingCount === 0
    ? undefined
    : { avg: p.ratingAvg, count: p.ratingCount };

/** The first of each key in order. */
function firstPer<T>(rows: T[], keyOf: (row: T) => string): T[] {
  const seen = new Set<string>();
  return rows.filter((row) => {
    const k = keyOf(row);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

export async function searchProducts(
  deps: Deps,
  input: In<"searchProducts">,
  correlationId: string,
): Promise<Out<"searchProducts">> {
  const log = deps.logger(correlationId);
  const words = tokenize(input.query);
  if (words.length === 0) return { items: [] };
  const now = new Date(deps.now());
  const candidates = await deps.vendors.listCandidates(
    {
      point: input.userPoint,
      kind: "product",
      fulfilment: input.fulfilment,
      at: now.toISOString(),
    },
    { correlationId },
  );
  const shortlist = candidates.items.slice(0, SHORTLIST);
  // No store passes the filter (§1 step 4: say so): NOT_SERVED, not an empty answer.
  if (shortlist.length === 0) throw refuse("NOT_SERVED");
  const distance = new Map(shortlist.map((c) => [c.locationId, c.distanceM]));
  const locationIds = [...distance.keys()];
  const query = await embedQuery(deps, words, log);

  const found = await deps.store.tx(ANONYMOUS, async (tx) => {
    const text = await termsOf(tx, words);
    const byText = await tx.searchProductsText(locationIds, text, MATCHES);
    const byVector =
      query === undefined
        ? []
        : await tx.searchProductsVector(locationIds, query.model, query.vector, MATCHES);
    const order = rrf([byText, byVector]);
    const rows = await tx.products(order);
    const byId = new Map(rows.map((r) => [r.id, r]));
    const ordered = order.flatMap((id) => byId.get(id) ?? []);
    const best = firstPer(ordered, (p) => p.locationId).slice(0, RANKED);
    const weights = await weightsFor(tx, best[0]?.category, false);
    return { best, weights };
  });
  if (found.best.length === 0) return { items: [] };

  const vendors = await profiles(
    deps,
    [...new Set(found.best.map((p) => p.vendorId))],
    correlationId,
    log,
  );
  const listed = found.best.filter((p) => vendors.has(p.vendorId));
  const candidatesOf: Candidate[] = listed.map((p) => {
    const profile = vendors.get(p.vendorId);
    return {
      id: p.id,
      distanceM: distance.get(p.locationId) ?? 0,
      priceCents: livePrice(p, now),
      rating: profile === undefined ? undefined : ratingOf(profile),
      acceptRate: profile?.acceptRate,
      onTimeRate: profile?.onTimeRate,
    };
  });
  const ranked = rank(candidatesOf, found.weights).slice(0, input.limit);
  const byId = new Map(listed.map((p) => [p.id, p]));
  return {
    items: ranked.flatMap(({ id, score }) => {
      const p = byId.get(id);
      const profile = p === undefined ? undefined : vendors.get(p.vendorId);
      if (p === undefined || profile === undefined) return [];
      const rating = ratingOf(profile);
      return [
        {
          productId: p.id,
          vendorId: p.vendorId,
          locationId: p.locationId,
          vendorName: profile.displayName,
          name: p.name,
          ...(p.sizeLabel === undefined ? {} : { sizeLabel: p.sizeLabel }),
          priceCents: livePrice(p, now),
          inStock: p.inStock,
          distanceM: distance.get(p.locationId) ?? 0,
          ...(rating === undefined ? {} : { rating }),
          score,
        },
      ];
    }),
  };
}

const ARRIVAL_WINDOW_MS = 24 * 3_600_000;

/** The first free slot at or after `at`, within a day; undefined when none or unreadable. */
async function firstSlot(
  deps: Deps,
  vendorId: string,
  at: Date,
  correlationId: string,
  log: Logger,
) {
  try {
    const out = await deps.vendors.getAvailability(
      {
        vendorId,
        range: {
          from: at.toISOString(),
          to: new Date(at.getTime() + ARRIVAL_WINDOW_MS).toISOString(),
        },
      },
      { correlationId },
    );
    return out.slots
      .map((s) => Date.parse(s.startsAt))
      .filter((t) => t >= at.getTime())
      .sort((a, b) => a - b)[0];
  } catch (error) {
    log.warn("availability_unread", {
      errorType: error instanceof Error ? error.name : typeof error,
    });
    return undefined;
  }
}

export async function searchServices(
  deps: Deps,
  input: In<"searchServices">,
  correlationId: string,
): Promise<Out<"searchServices">> {
  const log = deps.logger(correlationId);
  const words = tokenize(input.need);
  const at = new Date(input.at);
  const candidates = await deps.vendors.listCandidates(
    {
      point: input.userPoint,
      kind: "service",
      ...(input.category === undefined ? {} : { category: input.category }),
      at: input.at,
    },
    { correlationId },
  );
  const shortlist = candidates.items.slice(0, SHORTLIST);
  if (shortlist.length === 0) throw refuse("NOT_SERVED");
  if (words.length === 0) return { items: [] };
  const distance = new Map<string, number>();
  for (const c of shortlist) {
    if (!distance.has(c.vendorId)) distance.set(c.vendorId, c.distanceM);
  }
  const vendorIds = [...distance.keys()];
  const query = await embedQuery(deps, words, log);

  const found = await deps.store.tx(ANONYMOUS, async (tx) => {
    const text = await termsOf(tx, words);
    const byText = await tx.searchServicesText(vendorIds, input.category, text, MATCHES);
    const byVector =
      query === undefined
        ? []
        : await tx.searchServicesVector(
            vendorIds,
            input.category,
            query.model,
            query.vector,
            MATCHES,
          );
    const order = rrf([byText, byVector]);
    const rows = await tx.services(order);
    const byId = new Map(rows.map((r) => [r.id, r]));
    const best = firstPer(
      order.flatMap((id) => byId.get(id) ?? []),
      (s) => s.vendorId,
    ).slice(0, RANKED);
    const weights = await weightsFor(tx, input.category ?? best[0]?.category, input.emergency);
    return { best, weights };
  });
  if (found.best.length === 0) return { items: [] };

  const ids = found.best.map((s) => s.vendorId);
  const [vendors, arrivals] = await Promise.all([
    profiles(deps, ids, correlationId, log),
    Promise.all(ids.map((id) => firstSlot(deps, id, at, correlationId, log))),
  ]);
  const arrival = new Map(ids.map((id, i) => [id, arrivals[i]]));
  const fee = (s: (typeof found.best)[number]) =>
    input.emergency ? (s.emergencyCalloutFeeCents ?? s.calloutFeeCents) : s.calloutFeeCents;
  const listed = found.best.filter((s) => vendors.has(s.vendorId));
  const ranked = rank(
    listed.map((s) => {
      const profile = vendors.get(s.vendorId);
      const arrives = arrival.get(s.vendorId);
      return {
        id: s.id,
        distanceM: distance.get(s.vendorId) ?? 0,
        etaMinutes: arrives === undefined ? undefined : (arrives - at.getTime()) / 60_000,
        priceCents: fee(s),
        rating: profile === undefined ? undefined : ratingOf(profile),
        acceptRate: profile?.acceptRate,
        onTimeRate: profile?.onTimeRate,
      };
    }),
    found.weights,
  );
  const byId = new Map(listed.map((s) => [s.id, s]));
  return {
    items: ranked.flatMap(({ id, score }) => {
      const s = byId.get(id);
      const profile = s === undefined ? undefined : vendors.get(s.vendorId);
      if (s === undefined || profile === undefined) return [];
      const arrives = arrival.get(s.vendorId);
      const rating = ratingOf(profile);
      return [
        {
          serviceId: s.id,
          vendorId: s.vendorId,
          vendorName: profile.displayName,
          name: s.name,
          category: s.category,
          pricingType: s.pricingType,
          ...(s.priceCents === undefined ? {} : { priceCents: s.priceCents }),
          ...(s.hourlyRateCents === undefined ? {} : { hourlyRateCents: s.hourlyRateCents }),
          calloutFeeCents: fee(s),
          ...(arrives === undefined ? {} : { arrivalAt: new Date(arrives).toISOString() }),
          distanceM: distance.get(s.vendorId) ?? 0,
          ...(rating === undefined ? {} : { rating }),
          score,
        },
      ];
    }),
  };
}

export async function getRankingWeights(
  deps: Deps,
  input: In<"getRankingWeights">,
): Promise<Out<"getRankingWeights">> {
  const row = await deps.store.tx(SYSTEM, (tx) => tx.weights(input.category));
  if (row === undefined) throw refuse("NOT_FOUND");
  const weights = RankingWeights.safeParse(row.weights);
  const emergency =
    row.emergencyWeights === undefined ? undefined : RankingWeights.safeParse(row.emergencyWeights);
  if (!weights.success || (emergency !== undefined && !emergency.success)) {
    throw refuse("UNAVAILABLE");
  }
  return {
    category: input.category,
    version: row.version,
    weights: weights.data,
    ...(emergency?.success === true ? { emergencyWeights: emergency.data } : {}),
  };
}
