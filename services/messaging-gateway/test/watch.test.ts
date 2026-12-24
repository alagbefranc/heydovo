import { beforeEach, describe, expect, it } from "vitest";

import type { Alert } from "../src/alerts";
import { LIMITS } from "../src/limits";
import type { DayUse, WatchDeps } from "../src/watch";
import { runWatch } from "../src/watch";
import { capturedLogger, memoryStore, NOW, NUMBER } from "./helpers";
import type { MemoryStore, OutboundRecord } from "./helpers";

/**
 * The runaway watch (audit H2): on the minute job every 5 minutes, it counts from what is already
 * stored and tells the owner once per kind per hour (a day for one number's day).
 */
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const OTHER = "+12045550188";
const USE_KEY = "messaging-gateway:model_use";

let store: MemoryStore;
let kv: Map<string, string>;
let days: Map<string, DayUse>;
let month: number;
let alerts: Alert[];
let now: number;
let lines: string[];
let broken: { get?: boolean; put?: (key: string) => boolean; alert?: boolean };

beforeEach(() => {
  store = memoryStore();
  kv = new Map();
  days = new Map();
  month = 0;
  alerts = [];
  now = NOW;
  lines = [];
  broken = {};
});

const deps = (): WatchDeps => {
  const captured = capturedLogger();
  captured.lines = lines;
  return {
    store,
    model: {
      modelUse: (from) => Promise.resolve([...days.values()].filter((d) => d.day >= from)),
      monthSpend: () => Promise.resolve(month),
    },
    state: {
      get: (key) =>
        broken.get === true
          ? Promise.reject(new Error("kv down"))
          : Promise.resolve(kv.get(key) ?? null),
      put: (key, value) => {
        if (broken.put?.(key) === true) return Promise.reject(new Error("kv down"));
        kv.set(key, value);
        return Promise.resolve();
      },
      delete: (key) => {
        kv.delete(key);
        return Promise.resolve();
      },
    },
    alert: (alert) => {
      if (broken.alert === true) return Promise.resolve(false);
      alerts.push(alert);
      return Promise.resolve(true);
    },
    now: () => now,
    log: {
      debug: () => undefined,
      info: (m, f) => lines.push(JSON.stringify({ m, ...f })),
      warn: (m, f) => lines.push(JSON.stringify({ m, ...f })),
      error: (m, f) => lines.push(JSON.stringify({ m, ...f })),
    },
  };
};
const run = () => runWatch(deps());
const kinds = () => alerts.map((a) => a.kind);

let n = 0;
/** `count` texts sent `ago` ms before now, each to its own number unless one is given. */
function texts(count: number, over: Partial<OutboundRecord> = {}, ago = MIN) {
  for (let i = 0; i < count; i += 1) {
    n += 1;
    store.outbound.push({
      id: `00000000-0000-7000-8000-${n.toString(16).padStart(12, "0")}`,
      idempotencyKey: `key-${String(n)}`,
      toE164: `+1204555${String(1000 + (n % 9000))}`,
      priority: "normal",
      textRedacted: "zebra-umbrella",
      createdAt: new Date(now - ago),
      status: "sent",
      ...over,
    });
  }
}
/** The model's totals for a UTC day so far. */
const use = (day: string, turns: number, microUsd = 0) => days.set(day, { day, turns, microUsd });
const DAY = "2026-12-03";

describe("texts", () => {
  it("in all: 300 in an hour is quiet, 301 is told once, and once an hour while it lasts", async () => {
    texts(LIMITS.textsPerHour);
    await run();
    expect(alerts).toEqual([]);
    texts(1);
    await run();
    expect(alerts).toEqual([{ kind: "too_many_texts", count: 301, limit: 300 }]);
    for (let i = 0; i < 11; i += 1) {
      now += 5 * MIN;
      texts(301);
      await run();
    }
    expect(alerts).toHaveLength(1);
    now += 5 * MIN;
    texts(301);
    await run();
    expect(kinds()).toEqual(["too_many_texts", "too_many_texts"]);
  });

  it("to one number: 40 in an hour is quiet, 41 is told", async () => {
    texts(LIMITS.textsPerNumberPerHour, { toE164: NUMBER });
    texts(LIMITS.textsPerNumberPerHour, { toE164: OTHER });
    await run();
    expect(alerts).toEqual([]);
    texts(1, { toE164: NUMBER, priority: "high" });
    await run();
    expect(alerts).toEqual([{ kind: "too_many_texts_one_number", count: 41, limit: 40 }]);
  });

  it("an hour ago or more, refused, or stopped here: not counted", async () => {
    texts(400, {}, HOUR);
    texts(400, { status: "refused", error: "opted_out" });
    await run();
    expect(alerts).toEqual([]);
  });

  it("a slow loop: over 200 of any kind to one number in 24 hours is told once a day", async () => {
    for (let h = 1; h <= 20; h += 1) texts(10, { toE164: NUMBER, priority: "high" }, h * HOUR);
    await run();
    expect(alerts).toEqual([]);
    texts(1, { toE164: NUMBER });
    await run();
    const told = { kind: "daily_texts_one_number", count: 201, limit: 200, stopped: false };
    expect(alerts).toEqual([told]);
    now += 6 * HOUR;
    texts(35, { toE164: NUMBER, priority: "high" });
    await run();
    expect(alerts).toHaveLength(1);
  });

  it("the daily stop is told once, however many texts it stops", async () => {
    texts(200, { toE164: NUMBER }, 3 * HOUR);
    texts(500, { toE164: NUMBER, status: "failed", error: "rate_limited" });
    await run();
    now += 5 * MIN;
    texts(500, { toE164: NUMBER, status: "failed", error: "rate_limited" });
    await run();
    const stopped = { kind: "daily_texts_one_number", count: 200, limit: 200, stopped: true };
    expect(alerts).toEqual([stopped]);
    // Hours later the same day, still stopping: not told again; the next day it is.
    now += 2 * HOUR;
    texts(5, { toE164: NUMBER, status: "failed", error: "rate_limited" });
    await run();
    expect(alerts).toHaveLength(1);
    now += 22 * HOUR;
    texts(5, { toE164: NUMBER, status: "failed", error: "rate_limited" });
    await run();
    expect(alerts).toHaveLength(2);
    expect(alerts[1]).toMatchObject({ kind: "daily_texts_one_number", stopped: true });
  });

  it("a stop is still told after the milder email that day; the milder one not after a stop", async () => {
    for (let h = 2; h <= 22; h += 1) texts(10, { toE164: NUMBER, priority: "high" }, h * HOUR);
    await run();
    now += 5 * MIN;
    texts(3, { toE164: NUMBER, status: "failed", error: "rate_limited" });
    await run();
    await run();
    now += 90 * MIN;
    texts(30, { toE164: NUMBER, priority: "high" });
    await run();
    expect(alerts.map((a) => (a.kind === "daily_texts_one_number" ? a.stopped : a.kind))).toEqual([
      false,
      true,
    ]);
    kv.delete("messaging-gateway:runaway_alerted:daily_texts_one_number");
    await run();
    expect(alerts).toHaveLength(2);
  });

  it("no number and no words in an alert, a marker or a log", async () => {
    texts(500, { toE164: NUMBER });
    await run();
    expect(kinds()).toEqual([
      "too_many_texts",
      "too_many_texts_one_number",
      "daily_texts_one_number",
    ]);
    const all = JSON.stringify([alerts, [...kv.entries()], lines]);
    expect(all).not.toMatch(/2045550|zebra/);
  });
});

describe("the model in the last hour, from its daily totals", () => {
  /** Runs every 5 minutes for `minutes`, the totals moved by `step` before each run. */
  async function every5(minutes: number, step: () => void = () => undefined) {
    for (let m = 0; m < minutes; m += 5) {
      now += 5 * MIN;
      step();
      await run();
    }
  }

  it("a first run has nothing to compare with: kept, nobody told, nothing thrown", async () => {
    use(DAY, 5000, 40_000_000);
    await run();
    expect(alerts).toEqual([]);
    expect(kv.has(USE_KEY)).toBe(true);
  });

  it("300 customer messages since is quiet; 301 is told once an hour", async () => {
    use(DAY, 1000);
    await run();
    use(DAY, 1300);
    await every5(5);
    expect(alerts).toEqual([]);
    use(DAY, 1301);
    await every5(20);
    expect(alerts).toEqual([{ kind: "too_many_model_turns", count: 301, limit: 300 }]);
  });

  it("only the last hour counts: 290 an hour all day is quiet", async () => {
    let turns = 0;
    await run();
    await every5(6 * 60, () => {
      turns += 24;
      use(DAY, turns);
    });
    expect(alerts).toEqual([]);
    // One snapshot per run, only as many as an hour needs.
    expect((JSON.parse(kv.get(USE_KEY) ?? "[]") as unknown[]).length).toBeLessThanOrEqual(14);
  });

  it("spend: told in US cents when an hour passes 50 cents, whoever and however it was spent", async () => {
    use(DAY, 10, 200_000);
    await run();
    use(DAY, 11, 700_000);
    await every5(5);
    expect(alerts).toEqual([]);
    use(DAY, 11, 730_000);
    await every5(5);
    expect(alerts).toEqual([{ kind: "model_spend_fast", count: 53, limit: 50 }]);
  });

  it("the UTC day changes: yesterday's last minutes and today's first count together", async () => {
    now = Date.UTC(2026, 11, 3, 23, 40);
    use(DAY, 1000);
    await run();
    use(DAY, 1200);
    now = Date.UTC(2026, 11, 4, 0, 5);
    use("2026-12-04", 100);
    await run();
    expect(alerts).toEqual([]);
    use("2026-12-04", 101);
    await every5(5);
    expect(alerts).toEqual([{ kind: "too_many_model_turns", count: 301, limit: 300 }]);
  });

  it("a new day's lower totals are not a drop, nor is an erased number's", async () => {
    use(DAY, 1000, 900_000);
    await run();
    use(DAY, 400, 900_000);
    await every5(5);
    now = Date.UTC(2026, 11, 4, 0, 5);
    await run();
    expect(alerts).toEqual([]);
  });

  it("the job stopped for hours, or its record is unreadable: starts again, nobody told", async () => {
    use(DAY, 10);
    await run();
    now += 3 * HOUR;
    use(DAY, 5000);
    await run();
    expect(alerts).toEqual([]);
    for (const bad of ["{", "null", "[1]", '[{"at":"x"}]', '{"at":1}']) {
      kv.set(USE_KEY, bad);
      now += 5 * MIN;
      use(DAY, 50_000);
      await run();
    }
    expect(alerts).toEqual([]);
    expect(lines.join("\n")).not.toContain("watch_failed");
  });
});

describe("the month's model budget", () => {
  it("50% and 80% are told once each a month; past both at once, only 80%", async () => {
    month = 24_999_999;
    await run();
    expect(alerts).toEqual([]);
    month = 25_000_000;
    await run();
    now += 5 * HOUR;
    await run();
    expect(alerts).toEqual([{ kind: "model_budget", percent: 50 }]);
    month = 40_000_000;
    await run();
    now += 5 * HOUR;
    await run();
    expect(alerts.slice(1)).toEqual([{ kind: "model_budget", percent: 80 }]);
    alerts = [];
    now = Date.UTC(2027, 0, 20);
    month = 45_000_000;
    await run();
    now += HOUR;
    await run();
    expect(alerts).toEqual([{ kind: "model_budget", percent: 80 }]);
  });
});

describe("the alert itself cannot loop, and a failure never hides the rest", () => {
  it("an alert that could not be written is tried again on the next run, then told once", async () => {
    texts(301);
    broken.alert = true;
    await run();
    expect(alerts).toEqual([]);
    broken.alert = false;
    now += 5 * MIN;
    await run();
    now += 5 * MIN;
    await run();
    expect(kinds()).toEqual(["too_many_texts"]);
  });

  it("without a marker that says it was told, nothing is told: never one per run", async () => {
    texts(301);
    broken.put = () => true;
    for (let i = 0; i < 5; i += 1) await run();
    expect(alerts).toEqual([]);
    expect(lines.join("\n")).toContain("watch_failed");
  });

  it("the texts' count failing does not stop the model's checks, and nothing throws", async () => {
    month = 25_000_000;
    store.failNext = "08006";
    await run();
    expect(kinds()).toEqual(["model_budget"]);
    expect(lines.join("\n")).toContain('"part":"sends"');
    broken.get = true;
    texts(301);
    await expect(run()).resolves.toBeUndefined();
  });
});
