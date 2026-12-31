import { beforeEach, describe, expect, it } from "vitest";

import { CodeCap, MAX_WRONG_CODES, PAUSE_MS } from "../src/worker/code-cap";
import { MemoryStorage } from "./cap-storage";

/**
 * The owner's rule (D-257): "after 10 wrong codes in an hour from someone already signed in, no more
 * codes for that session for an hour". One counter is one session. A try is counted before its code
 * is checked, and given back only by the Worker's word that it cost nothing.
 */

const MINUTE = 60_000;
const START = Date.UTC(2026, 11, 25, 18, 0, 0);

let clock = START;
let storage: MemoryStorage;
let cap: CodeCap;
beforeEach(() => {
  clock = START;
  storage = new MemoryStorage();
  cap = new CodeCap(storage, () => clock);
});

/** This many wrong codes, one a minute; the clock ends at the last one. */
async function wrong(times: number): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    if (i > 0) clock += MINUTE;
    expect((await cap.take()).isAllowed, `try ${String(i + 1)}`).toBe(true);
  }
}
const isAllowed = async (): Promise<boolean> => (await cap.take()).isAllowed;

describe("ten wrong codes in an hour", () => {
  it("are the owner's numbers", () => {
    expect([MAX_WRONG_CODES, PAUSE_MS]).toEqual([10, 60 * MINUTE]);
  });

  it("are let through, and the tenth says how long nothing more is", async () => {
    await wrong(9);
    clock += MINUTE;
    expect(await cap.take()).toEqual({ isAllowed: true, at: clock, waitS: 3_600 });
  });

  it("stop every code for an hour from the tenth, however often it is asked, then start again", async () => {
    await wrong(10);
    const tenth = clock;
    clock += 1;
    expect(await cap.take()).toEqual({ isAllowed: false, waitS: 3_600 });
    // The first of the ten is over an hour old here: the pause is the tenth's, not the first's.
    clock = tenth + 55 * MINUTE;
    expect(await cap.take()).toEqual({ isAllowed: false, waitS: 5 * 60 });
    clock = tenth + PAUSE_MS - 1;
    expect(await cap.take()).toEqual({ isAllowed: false, waitS: 1 });
    // Asking did not make it longer.
    clock = tenth + PAUSE_MS;
    await wrong(10);
    expect(await isAllowed()).toBe(false);
  });

  it("are counted over any hour, not by the clock's", async () => {
    await wrong(9);
    // An hour after the first, that one no longer counts; the other eight do.
    clock = START + PAUSE_MS;
    expect(await cap.take()).toEqual({ isAllowed: true, at: clock });
    expect(await cap.take()).toMatchObject({ isAllowed: true, waitS: 3_600 });
    expect(await isAllowed()).toBe(false);
  });

  it("are not reached by nine an hour", async () => {
    for (let hour = 0; hour < 3; hour += 1) {
      clock = START + hour * PAUSE_MS;
      for (let i = 0; i < 9; i += 1) expect(await isAllowed()).toBe(true);
    }
  });
});

describe("tries made at the same moment", () => {
  it("never get more than ten through", async () => {
    const tries = await Promise.all(Array.from({ length: 50 }, () => cap.take()));
    expect(tries.filter((t) => t.isAllowed)).toHaveLength(10);
    expect(await isAllowed()).toBe(false);
  });

  it("leave room for exactly those given back", async () => {
    const tries = await Promise.all(Array.from({ length: 10 }, () => cap.take()));
    for (const t of tries.slice(0, 2)) if (t.isAllowed) cap.giveBack(t.at);
    const more = await Promise.all(Array.from({ length: 20 }, () => cap.take()));
    expect(more.filter((t) => t.isAllowed)).toHaveLength(2);
  });
});

describe("a try given back", () => {
  it("does not count, and forgives none of the wrong ones", async () => {
    await wrong(9);
    // The store's owner gives a right code meanwhile, ten times over.
    for (let i = 0; i < 10; i += 1) {
      clock += 1_000;
      const right = await cap.take();
      expect(right.isAllowed).toBe(true);
      if (right.isAllowed) cap.giveBack(right.at);
    }
    expect(await isAllowed()).toBe(true);
    expect(await isAllowed()).toBe(false);
  });

  it("frees one try once, and only its own", async () => {
    await wrong(10);
    cap.giveBack(clock);
    cap.giveBack(clock);
    cap.giveBack(clock + 1);
    expect(await isAllowed()).toBe(true);
    expect(await isAllowed()).toBe(false);
  });
});

describe("what is kept", () => {
  it("is the times of the tries, for an hour after the last, then nothing", async () => {
    await wrong(3);
    expect([...storage.stored.values()]).toEqual([[START, START + MINUTE, START + 2 * MINUTE]]);
    expect(storage.alarm).toBe(clock + PAUSE_MS);
    clock = storage.alarm ?? 0;
    await cap.expire();
    expect([storage.stored.size, storage.alarm]).toEqual([0, undefined]);
  });

  it("outlives an alarm that rings just after a new try", async () => {
    await wrong(1);
    const rings = storage.alarm ?? 0;
    clock = rings - 1;
    await wrong(1);
    clock = rings;
    await cap.expire();
    expect(storage.alarm).toBe(rings - 1 + PAUSE_MS);
    // The new try still counts, and only that one: nine more are let through.
    const more = await Promise.all(Array.from({ length: 20 }, () => cap.take()));
    expect(more.filter((t) => t.isAllowed)).toHaveLength(9);
  });

  it("outlives an alarm that comes too early", async () => {
    await wrong(10);
    const due = clock + PAUSE_MS;
    storage.alarm = undefined;
    clock = due - 1;
    await cap.expire();
    expect(storage.alarm).toBe(due);
    expect(await isAllowed()).toBe(false);
  });

  it("is nothing again when a try is given back after the hour", async () => {
    const late = await cap.take();
    clock += PAUSE_MS;
    await cap.expire();
    if (late.isAllowed) cap.giveBack(late.at);
    expect(storage.stored.size).toBe(0);
  });

  it("is read back by an object that starts anew", async () => {
    await wrong(10);
    cap = new CodeCap(storage, () => clock);
    expect(await isAllowed()).toBe(false);
  });
});
