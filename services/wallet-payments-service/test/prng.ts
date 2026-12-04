/**
 * A small seeded generator for the property tests (no new dependency): mulberry32. Each property
 * runs many cases from fixed seeds, so a failure names its seed and is repeatable.
 */
export function prng(seed: number) {
  let a = seed >>> 0;
  const next = (): number => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
  const int = (min: number, max: number): number => min + Math.floor(next() * (max - min + 1));
  return { next, int, pick: <T>(items: readonly T[]): T => items[int(0, items.length - 1)] as T };
}

export type Prng = ReturnType<typeof prng>;

/** Runs `property` for `runs` seeds; the seed is in the failure message. */
export function forAll(runs: number, property: (r: Prng, seed: number) => void): void {
  for (let seed = 1; seed <= runs; seed += 1) {
    try {
      property(prng(seed), seed);
    } catch (error) {
      throw new Error(
        `seed ${String(seed)}: ${error instanceof Error ? error.message : String(error)}`,
        {
          cause: error,
        },
      );
    }
  }
}
