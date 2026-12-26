/**
 * The limit on wrong codes from someone already signed in (D-257): after 10 wrong codes in an hour,
 * no more codes for that session for an hour, right ones too, and the person stays signed in. One
 * counter is one session (`code-cap-object.ts` gives each its own Durable Object), so its calls run
 * one after the other, and nothing here waits between reading the tries and writing them: tries made
 * at the same moment cannot pass together.
 *
 * A try is counted BEFORE its code is checked (`take`) and stays counted, unless the Worker says it
 * cost nothing (`giveBack`: the code was right, or nobody looked at it). A right code gives
 * back its own try only: it forgives none of the wrong ones, or someone guessing beside the store's
 * owner would start again at zero each time the owner typed a code.
 *
 * Under ten, each try is forgotten an hour after it was made. At ten, all of them stand until an hour
 * after the last one, and then all are forgotten. Kept: the times of the tries, and nothing about whose.
 */

export const MAX_WRONG_CODES = 10;
export const PAUSE_MS = 60 * 60_000;

/** The part of a Durable Object's storage the counter uses (unit tests give one in memory). */
export interface CapStorage {
  kv: { get(key: string): unknown; put(key: string, value: unknown): void };
  setAlarm(at: number): Promise<void>;
  deleteAll(): Promise<void>;
}

/** `waitS`: the seconds until a code is looked at again. With an allowed try, only on the tenth. */
export type Try =
  { isAllowed: true; at: number; waitS?: number } | { isAllowed: false; waitS: number };

/** The counters as the Worker reaches them (the Durable Object binding `VP_CODE_CAP`). */
export interface CodeCaps {
  getByName(name: string): { take(): Promise<Try>; giveBack(at: number): Promise<void> };
}

const TRIES = "tries";

export class CodeCap {
  constructor(
    private readonly storage: CapStorage,
    private readonly now: () => number = () => Date.now(),
  ) {}

  /** Counts one try before its code is checked; refused when ten already stand. */
  async take(): Promise<Try> {
    const now = this.now();
    const tries = this.standing(now);
    if (tries.length >= MAX_WRONG_CODES) {
      return { isAllowed: false, waitS: Math.ceil((Math.max(...tries) + PAUSE_MS - now) / 1_000) };
    }
    tries.push(now);
    this.storage.kv.put(TRIES, tries);
    await this.storage.setAlarm(now + PAUSE_MS);
    return {
      isAllowed: true,
      at: now,
      ...(tries.length === MAX_WRONG_CODES ? { waitS: PAUSE_MS / 1_000 } : {}),
    };
  }

  /** The try made at `at` cost nothing. One that is no longer there is left alone. */
  giveBack(at: number): void {
    const tries = this.standing(this.now());
    const index = tries.indexOf(at);
    if (index < 0) return;
    tries.splice(index, 1);
    this.storage.kv.put(TRIES, tries);
  }

  /** The alarm, an hour after the last try: nothing stands any more, so nothing is kept. */
  async expire(): Promise<void> {
    const tries = this.standing(this.now());
    if (tries.length > 0) await this.storage.setAlarm(Math.max(...tries) + PAUSE_MS);
    else await this.storage.deleteAll();
  }

  private standing(now: number): number[] {
    const tries = (this.storage.kv.get(TRIES) ?? []) as number[];
    const isLive = (at: number): boolean => now - at < PAUSE_MS;
    if (tries.length >= MAX_WRONG_CODES) return isLive(Math.max(...tries)) ? tries : [];
    return tries.filter(isLive);
  }
}
