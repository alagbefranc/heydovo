import { describe, expect, it } from "vitest";

import {
  bayesianRating,
  DEFAULT_WEIGHTS,
  EMERGENCY_WEIGHTS,
  normalise,
  platformMean,
  rank,
} from "../src/ranking";
import type { Candidate } from "../src/ranking";

const ZERO = {
  proximity: 0,
  eta: 0,
  price: 0,
  rating: 0,
  reliability: 0,
  familiarity: 0,
};

const c = (id: string, over: Partial<Candidate> = {}): Candidate => ({
  id,
  distanceM: 1000,
  ...over,
});

describe("the default weights are §1's table", () => {
  it("goods (and non-emergency trades)", () => {
    expect(DEFAULT_WEIGHTS).toEqual({
      proximity: 0.4,
      eta: 0.15,
      price: 0.15,
      rating: 0.15,
      reliability: 0.1,
      familiarity: 0.05,
    });
  });

  it("emergency trades", () => {
    expect(EMERGENCY_WEIGHTS).toEqual({
      proximity: 0.15,
      eta: 0.5,
      price: 0.05,
      rating: 0.15,
      reliability: 0.15,
      familiarity: 0,
    });
  });
});

describe("normalise (best = 1 across the shortlist)", () => {
  it("lower is better: the smallest is 1, the largest 0, linear between", () => {
    expect(normalise([100, 300, 200], "lower")).toEqual([1, 0, 0.5]);
  });

  it("higher is better", () => {
    expect(normalise([4, 5, 3], "higher")).toEqual([0.5, 1, 0]);
  });

  it("all equal: every one is the best", () => {
    expect(normalise([7, 7], "lower")).toEqual([1, 1]);
  });

  it("a missing value scores 0, and the others are spread without it", () => {
    expect(normalise([undefined, 10, 20], "lower")).toEqual([0, 1, 0]);
    expect(normalise([undefined, undefined], "higher")).toEqual([0, 0]);
  });
});

describe("bayesianRating: (C·m + Σratings) / (C + n), C = 10", () => {
  it("pulls a few ratings toward the platform mean", () => {
    // 2 ratings of 5 against a mean of 4: (10·4 + 10) / 12.
    expect(bayesianRating({ avg: 5, count: 2 }, 4)).toBeCloseTo(50 / 12, 10);
  });

  it("many ratings stay near their own average; none is the mean", () => {
    expect(bayesianRating({ avg: 3, count: 1000 }, 4.5)).toBeCloseTo(3.0149, 3);
    expect(bayesianRating(undefined, 4.2)).toBe(4.2);
    expect(bayesianRating({ avg: 5, count: 0 }, 4.2)).toBe(4.2);
  });

  it("platformMean: the count-weighted mean of the rated, undefined with none", () => {
    expect(platformMean([{ avg: 5, count: 1 }, { avg: 3, count: 3 }, undefined])).toBe(3.5);
    expect(platformMean([undefined])).toBeUndefined();
  });
});

describe("rank", () => {
  it("weights each signal: the score is Σ weight × signal over Σ weights, in 0..1", () => {
    const out = rank(
      [
        c("near", { distanceM: 500, priceCents: 900 }),
        c("cheap", { distanceM: 900, priceCents: 500 }),
      ],
      { ...ZERO, proximity: 0.4, price: 0.15 },
    );
    expect(out.map((r) => r.id)).toEqual(["near", "cheap"]);
    expect(out[0]?.score).toBeCloseTo(0.4 / 0.55, 10);
    expect(out[1]?.score).toBeCloseTo(0.15 / 0.55, 10);
  });

  it("the weights decide: price-only puts the cheap one first", () => {
    const out = rank(
      [
        c("near", { distanceM: 500, priceCents: 900 }),
        c("cheap", { distanceM: 900, priceCents: 500 }),
      ],
      { ...ZERO, price: 1 },
    );
    expect(out.map((r) => r.id)).toEqual(["cheap", "near"]);
    expect(out[0]?.score).toBe(1);
  });

  it("emergency weights put the fastest arrival first, goods weights the nearest", () => {
    const list = [
      c("near-slow", { distanceM: 300, etaMinutes: 240, rating: { avg: 4.5, count: 20 } }),
      c("far-fast", { distanceM: 6000, etaMinutes: 30, rating: { avg: 4.5, count: 20 } }),
    ];
    expect(rank(list, EMERGENCY_WEIGHTS).map((r) => r.id)).toEqual(["far-fast", "near-slow"]);
    expect(rank(list, DEFAULT_WEIGHTS).map((r) => r.id)).toEqual(["near-slow", "far-fast"]);
  });

  it("rating uses the Bayesian value: one 5-star rating does not beat many 4.8s", () => {
    const out = rank(
      [
        c("one-review", { rating: { avg: 5, count: 1 } }),
        c("many", { rating: { avg: 4.8, count: 200 } }),
        c("low", { rating: { avg: 3, count: 50 } }),
      ],
      { ...ZERO, rating: 1 },
    );
    expect(out.map((r) => r.id)).toEqual(["many", "one-review", "low"]);
  });

  it("an unrated vendor gets the platform mean (n = 0), not the worst rating", () => {
    const out = rank(
      [
        c("new", {}),
        c("top", { rating: { avg: 4.9, count: 50 } }),
        c("poor", { rating: { avg: 3, count: 50 } }),
      ],
      { ...ZERO, rating: 1 },
    );
    expect(out.map((r) => r.id)).toEqual(["top", "new", "poor"]);
    const score = Object.fromEntries(out.map((r) => [r.id, r.score]));
    // Mean (4.9·50 + 3·50) / 100 = 3.95; Bayesian top (39.5 + 245) / 60 = 4.7417, poor
    // (39.5 + 150) / 60 = 3.1583, so new sits halfway: (3.95 − 3.1583) / (4.7417 − 3.1583).
    expect(score["new"]).toBeCloseTo(0.5, 6);
    expect(score["poor"]).toBe(0);
  });

  it("reliability is 0.5·accept_rate + 0.5·on_time_rate; familiarity counts", () => {
    const out = rank(
      [
        c("a", { acceptRate: 1, onTimeRate: 0.5 }),
        c("b", { acceptRate: 0.9, onTimeRate: 0.9 }),
        c("c", { familiar: true }),
      ],
      { ...ZERO, reliability: 0.5, familiarity: 0.5 },
    );
    expect(out.map((r) => r.id)).toEqual(["b", "c", "a"]);
  });

  it("with no familiar vendor, familiarity adds nothing to anyone's score", () => {
    const out = rank([c("a"), c("b")], { ...ZERO, proximity: 0.5, familiarity: 0.5 });
    expect(out.map((r) => r.score)).toEqual([0.5, 0.5]);
  });

  it("ties: shorter travel (distance) wins, then the higher rating, then the id", () => {
    const out = rank(
      [
        c("z", { distanceM: 800, rating: { avg: 4, count: 10 } }),
        c("y", { distanceM: 800, rating: { avg: 5, count: 10 } }),
        c("x", { distanceM: 400 }),
        c("w", { distanceM: 800, rating: { avg: 5, count: 10 } }),
      ],
      ZERO,
    );
    expect(out.map((r) => r.id)).toEqual(["x", "w", "y", "z"]);
    expect(out.every((r) => r.score === 0)).toBe(true);
  });

  it("an empty shortlist ranks to nothing", () => {
    expect(rank([], DEFAULT_WEIGHTS)).toEqual([]);
  });
});
