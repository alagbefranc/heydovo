import type { RankingWeights } from "@heydovo/contracts";
import type { z } from "zod";

/**
 * Vendor ranking, step 3 of docs/ALGORITHMS.md §1: each signal normalised to 0..1 across the
 * shortlist (best = 1), the score Σ weight × signal divided by Σ weights (so it stays in 0..1
 * whatever the weights add up to), ties by shorter travel, then higher rating, then the id.
 */

export type Weights = z.infer<typeof RankingWeights>;

/** §1's defaults for goods and non-emergency trades. */
export const DEFAULT_WEIGHTS: Weights = {
  proximity: 0.4,
  eta: 0.15,
  price: 0.15,
  rating: 0.15,
  reliability: 0.1,
  familiarity: 0.05,
};

/** §1's defaults for emergency trades. */
export const EMERGENCY_WEIGHTS: Weights = {
  proximity: 0.15,
  eta: 0.5,
  price: 0.05,
  rating: 0.15,
  reliability: 0.15,
  familiarity: 0,
};

export interface Rating {
  avg: number;
  count: number;
}

export interface Candidate {
  id: string;
  /**
   * Straight-line distance. shortcut: it stands in for travel time (§1 step 2 asks a maps API:
   * Mapbox, D-104 item 6, not called here yet, docs/PENDING.md) in proximity and in the tie-break.
   */
  distanceM: number;
  /** Delivery ETA or trade arrival, when known. */
  etaMinutes?: number | undefined;
  /** What the user pays: items (+ delivery when quoted), or the call-out fee. */
  priceCents?: number | undefined;
  rating?: Rating | undefined;
  acceptRate?: number | undefined;
  onTimeRate?: number | undefined;
  /** The user ordered before and rated ≥ 4. */
  familiar?: boolean | undefined;
}

export interface Ranked {
  id: string;
  score: number;
}

const C = 10;

/** (C·m + Σratings) / (C + n); with no ratings, the mean. */
export function bayesianRating(rating: Rating | undefined, mean: number): number {
  if (rating === undefined || rating.count === 0) return mean;
  return (C * mean + rating.avg * rating.count) / (C + rating.count);
}

/**
 * shortcut: `m` is the platform mean (§1); until analytics or vendor-service report it, the
 * count-weighted mean of the shortlist's rated vendors stands in.
 */
export function platformMean(ratings: readonly (Rating | undefined)[]): number | undefined {
  let sum = 0;
  let count = 0;
  for (const r of ratings) {
    if (r === undefined || r.count === 0) continue;
    sum += r.avg * r.count;
    count += r.count;
  }
  return count === 0 ? undefined : sum / count;
}

export function normalise(
  values: readonly (number | undefined)[],
  better: "lower" | "higher",
): number[] {
  const known = values.filter((v): v is number => v !== undefined);
  if (known.length === 0) return values.map(() => 0);
  const min = Math.min(...known);
  const max = Math.max(...known);
  return values.map((v) => {
    if (v === undefined) return 0;
    if (max === min) return 1;
    return better === "lower" ? (max - v) / (max - min) : (v - min) / (max - min);
  });
}

const reliabilityOf = (c: Candidate): number | undefined =>
  c.acceptRate === undefined || c.onTimeRate === undefined
    ? undefined
    : 0.5 * c.acceptRate + 0.5 * c.onTimeRate;

const SIGNALS = Object.keys(DEFAULT_WEIGHTS) as (keyof Weights)[];

export function rank(candidates: readonly Candidate[], weights: Weights): Ranked[] {
  const mean = platformMean(candidates.map((c) => c.rating));
  // An unrated vendor (n = 0) gets the mean, as §1 says, not the bottom of the shortlist.
  const ratings = candidates.map((c) =>
    mean === undefined ? undefined : bayesianRating(c.rating, mean),
  );
  const signals: Record<keyof Weights, number[]> = {
    proximity: normalise(
      candidates.map((c) => c.distanceM),
      "lower",
    ),
    eta: normalise(
      candidates.map((c) => c.etaMinutes),
      "lower",
    ),
    price: normalise(
      candidates.map((c) => c.priceCents),
      "lower",
    ),
    rating: normalise(ratings, "higher"),
    reliability: normalise(candidates.map(reliabilityOf), "higher"),
    // Yes or no, not spread across the shortlist: with no familiar vendor nobody gains from it.
    familiarity: candidates.map((c) => (c.familiar === true ? 1 : 0)),
  };
  const total = SIGNALS.reduce((sum, k) => sum + weights[k], 0);
  const scored = candidates.map((c, i) => {
    const raw = SIGNALS.reduce((sum, k) => sum + weights[k] * (signals[k][i] ?? 0), 0);
    return {
      id: c.id,
      distanceM: c.distanceM,
      rating: ratings[i] ?? 0,
      score: total === 0 ? 0 : Math.min(1, raw / total),
    };
  });
  scored.sort(
    (a, b) =>
      b.score - a.score ||
      a.distanceM - b.distanceM ||
      b.rating - a.rating ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  return scored.map(({ id, score }) => ({ id, score }));
}
