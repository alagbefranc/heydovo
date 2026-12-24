import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { appliedLately, justApplied, markApplied } from "../src/lib/just-applied";

/** After a store applies, its new token names it a few seconds before every service knows it. */
describe("a store that has just applied", () => {
  const kept = new Map<string, string>();
  const storage = {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => kept.set(key, value),
  } as unknown as Storage;
  const refusing = {
    getItem: () => {
      throw new Error("refused");
    },
    setItem: () => {
      throw new Error("refused");
    },
  } as unknown as Storage;

  beforeEach(() => {
    kept.clear();
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("is worth asking for again, a few seconds apart, for a minute and no longer", async () => {
    markApplied(storage);
    let asked = 0;
    const until = (async () => {
      while (await justApplied(storage)) asked += 1;
    })();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(asked).toBe(1);
    await vi.advanceTimersByTimeAsync(57_000);
    await until;
    expect(asked).toBe(20);
    expect(await justApplied(storage)).toBe(false);
  });

  it("is not told that it has no store for the hour after, however slow the news is", async () => {
    expect(appliedLately(storage)).toBe(false);
    markApplied(storage);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await justApplied(storage)).toBe(false);
    expect(appliedLately(storage)).toBe(true);
    await vi.advanceTimersByTimeAsync(59 * 60_000 - 1);
    expect(appliedLately(storage)).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(appliedLately(storage)).toBe(false);
    kept.set("vp-applied-at", String(Date.now() + 60_000));
    expect(appliedLately(storage)).toBe(false);
    expect(appliedLately(refusing)).toBe(false);
  });

  it("says no at once to anyone else, whatever the browser keeps", async () => {
    expect(await justApplied(storage)).toBe(false);
    for (const odd of ["", "soon", "-1", "NaN", String(Date.now() + 60_000)]) {
      kept.set("vp-applied-at", odd);
      expect(await justApplied(storage), odd).toBe(false);
    }
    expect(() => {
      markApplied(refusing);
    }).not.toThrow();
    expect(await justApplied(refusing)).toBe(false);
  });
});
