import { type CapStorage, CodeCap, type CodeCaps, type Try } from "../src/worker/code-cap";

/**
 * A Durable Object's storage as the counter uses it, in memory: the synchronous key-value calls keep
 * a copy, setting the alarm is answered later (so calls made at once really interleave), and
 * `deleteAll` takes the alarm too (as Cloudflare does since compatibility date 2026-02-24). The real
 * one runs in test/code-cap-object.test.ts.
 */
export class MemoryStorage implements CapStorage {
  readonly stored = new Map<string, unknown>();
  alarm: number | undefined;
  readonly kv = {
    get: (key: string): unknown => structuredClone(this.stored.get(key)),
    put: (key: string, value: unknown): void => {
      this.stored.set(key, structuredClone(value));
    },
  };
  async setAlarm(at: number): Promise<void> {
    this.alarm = at;
    await new Promise((resolve) => setImmediate(resolve));
  }
  deleteAll(): Promise<void> {
    this.stored.clear();
    this.alarm = undefined;
    return Promise.resolve();
  }
}

/** The Worker's `VP_CODE_CAP` binding: the real counter behind each name, on a clock of its own. */
export class MemoryCaps implements CodeCaps {
  readonly counters = new Map<string, CodeCap>();
  /** Milliseconds this clock is ahead. */
  ahead = 0;
  getByName(name: string): ReturnType<CodeCaps["getByName"]> {
    const cap =
      this.counters.get(name) ?? new CodeCap(new MemoryStorage(), () => Date.now() + this.ahead);
    this.counters.set(name, cap);
    return {
      take: (): Promise<Try> => cap.take(),
      giveBack: (at: number): Promise<void> => {
        cap.giveBack(at);
        return Promise.resolve();
      },
    };
  }
}
