import type { Address } from "@heydovo/contracts";

import type { ProviderConfigRow } from "./store";

/**
 * docs/ALGORITHMS.md §11, written for any number of providers (with Uber Direct alone it comes
 * down to its one quote).
 */

/** Step 4: a provider limited to regions serves only there (the store's province or city). */
export function inRegion(config: ProviderConfigRow, pickup: Address): boolean {
  if (config.regions === undefined) return true;
  const province = pickup.province;
  const city = `${province}:${pickup.city.trim().toLowerCase()}`;
  return config.regions.includes(province) || config.regions.includes(city);
}

interface Ranked {
  feeCents: number;
  etaAt: Date;
  priority: number;
}

/**
 * Step 3: the lowest fee, unless its ETA is more than `toleranceMin` later than the fastest; then
 * the fastest. Ties: the earlier, then the higher priority (lower number). The best comes first,
 * the rest follow by fee. `quotes` is never empty.
 */
export function rankQuotes<T extends Ranked>(quotes: readonly T[], toleranceMin: number): T[] {
  const time = (q: T) => q.etaAt.getTime();
  const byFee = [...quotes].sort(
    (a, b) => a.feeCents - b.feeCents || time(a) - time(b) || a.priority - b.priority,
  );
  const byEta = [...quotes].sort(
    (a, b) => time(a) - time(b) || a.feeCents - b.feeCents || a.priority - b.priority,
  );
  const [cheapest] = byFee;
  const [fastest] = byEta;
  if (cheapest === undefined || fastest === undefined) throw new Error("no quotes to rank");
  const best = time(cheapest) - time(fastest) > toleranceMin * 60_000 ? fastest : cheapest;
  return [best, ...byFee.filter((q) => q !== best)];
}
