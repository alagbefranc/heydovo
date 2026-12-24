import { describe, expect, it } from "vitest";

import migration from "../../../db/migrations/0055_monitor_outbox.sql?raw";
import type { Mailer, Store } from "../src/checks";
import { lookFailed, outboxReport, type OutboxRow, PARTS, watchOutboxes } from "../src/outbox";

/** ops-monitor's watch over events that wait in a service's outbox (D-240; src/outbox.ts). */

const START = new Date("2026-12-24T10:00:00Z");
const MINUTE = 60_000;
const DAY = 24 * 60;

/** A monitor with its store and inbox, on a clock that a test moves by minutes. */
function monitor(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  const sent: { subject: string; lines: readonly string[] }[] = [];
  const keys = new Set<string>();
  let broken: { put?: (key: string) => boolean; mail?: boolean } = {};
  const store: Store = {
    get: (key) => Promise.resolve(data.get(key) ?? null),
    put: (key, value) => {
      keys.add(key);
      if (broken.put?.(key) === true) return Promise.reject(new Error("KV write failed"));
      data.set(key, value);
      return Promise.resolve();
    },
  };
  const mailer: Mailer = {
    send: (subject, lines) => {
      if (broken.mail === true) return Promise.reject(new Error("send failed"));
      sent.push({ subject, lines });
      return Promise.resolve();
    },
  };
  let minute = 0;
  const now = () => new Date(START.getTime() + minute * MINUTE);
  return {
    data,
    sent,
    keys,
    store,
    report: () => outboxReport({ store, now: now() }),
    subjects: () => sent.map((mail) => mail.subject),
    text: () => sent.map((mail) => [mail.subject, ...mail.lines].join("\n")).join("\n\n"),
    breaks: (what: typeof broken) => {
      broken = what;
    },
    /** One run at `at` minutes from the start: `waiting` gives each service's oldest row's minute. */
    run: (at: number, waiting: Record<string, number>, count = 3) => {
      minute = at;
      const rows: OutboxRow[] = Object.keys(PARTS).map((service) => {
        const written = waiting[service];
        return written === undefined
          ? { service, waiting: 0, oldest: null }
          : { service, waiting: count, oldest: new Date(START.getTime() + written * MINUTE) };
      });
      return watchOutboxes(rows, { store, mailer, now: now(), environment: "staging" });
    },
    /** One look at `at` minutes from the start that got no answer from the database. */
    fail: (at: number) => {
      minute = at;
      return lookFailed({ store, mailer, now: now(), environment: "staging" });
    },
    /** The quarter-hour runs from `from` to `to` (minutes), both included. */
    async runs(from: number, to: number, waiting: Record<string, number>) {
      for (let at = from; at <= to; at += 15) await this.run(at, waiting).catch(() => undefined);
    },
  };
}

const WALLET = "wallet-payments-service";
const TEXTS = "messaging-gateway";

describe("watchOutboxes", () => {
  it("says nothing while events go out, or wait no more than half an hour", async () => {
    const m = monitor();
    await m.run(0, {});
    expect(await m.run(45, { [WALLET]: 15 })).toEqual({ stuck: [], told: false });
    expect(m.sent).toEqual([]);
    expect(m.data.get("outbox:state")).toBeUndefined();
  });

  it("one email when an event has waited longer, then one a day at most while it lasts", async () => {
    const m = monitor();
    expect(await m.run(45, { [WALLET]: 14 })).toEqual({ stuck: [WALLET], told: true });
    await m.runs(60, 45 + DAY - 15, { [WALLET]: 14 });
    expect(m.subjects()).toEqual(["Stuck inside Dovo: payments"]);
    await m.runs(45 + DAY, 45 + 3 * DAY - 15, { [WALLET]: 14 });
    expect(m.subjects()).toEqual([
      "Stuck inside Dovo: payments",
      "Still stuck inside Dovo: payments",
      "Still stuck inside Dovo: payments",
    ]);
  });

  it("says in plain words what waits, since when, what it can mean and what to ask", async () => {
    const m = monitor();
    await m.run(45, { [WALLET]: 14 });
    expect(m.sent[0]?.lines).toEqual([
      "The parts of Dovo tell each other what happened with small internal messages. They normally go out within a minute.",
      "These have waited too long (staging):",
      "- payments (wallet-payments-service): 3 waiting, the oldest for 31 minutes.",
      "  What it can mean: an order may not know that it was paid, and a customer may not hear about a refund.",
      "Nothing is lost: they are kept, and go out once the cause is gone.",
      'What to do: ask Claude now: "Events are stuck in the outbox of wallet-payments-service in staging. Why?"',
      "You get one email when it is over, one if another part gets stuck, and otherwise at most one a day.",
    ]);
  });

  it("one email when it is over, once nothing has waited too long for an hour", async () => {
    const m = monitor();
    await m.run(45, { [WALLET]: 14 });
    // Its oldest row is sent and a later one is stuck: still the same thing.
    await m.run(60, { [WALLET]: 20 });
    await m.runs(75, 120, {});
    expect(m.sent).toHaveLength(1);
    await m.runs(135, 600, {});
    expect(m.subjects()).toEqual([
      "Stuck inside Dovo: payments",
      "No longer stuck inside Dovo: payments",
    ]);
    expect(m.sent[1]?.lines).toEqual([
      "- payments (wallet-payments-service): nothing has waited too long for the last hour. The oldest had waited since 2026-12-24T10:14:00.000Z.",
      "Customers or stores may have heard late about something from that time.",
      "Nothing to do now.",
    ]);
  });

  it("on and off within the hour is one thing, not an email each time", async () => {
    const m = monitor();
    for (let at = 45; at < 45 + DAY; at += 30) {
      await m.run(at, { [WALLET]: at - 31 });
      await m.run(at + 15, {});
    }
    expect(m.subjects()).toEqual(["Stuck inside Dovo: payments"]);
  });

  it("stuck again after it was over is told again", async () => {
    const m = monitor();
    await m.run(45, { [WALLET]: 14 });
    await m.runs(60, 120, {});
    await m.run(135, { [WALLET]: 100 });
    expect(m.subjects()).toEqual([
      "Stuck inside Dovo: payments",
      "No longer stuck inside Dovo: payments",
      "Stuck inside Dovo: payments",
    ]);
  });

  it("several at once are one email; another part later is one more, which names them all", async () => {
    const m = monitor();
    await m.run(45, { [WALLET]: 14, [TEXTS]: 0 });
    await m.run(60, { [WALLET]: 14, [TEXTS]: 0 });
    await m.run(75, { [WALLET]: 14, [TEXTS]: 0, "delivery-service": 40 });
    expect(m.subjects()).toEqual([
      "Stuck inside Dovo: payments, texts",
      "Stuck inside Dovo: payments, deliveries, texts",
    ]);
    expect(m.text()).toContain('"Events are stuck in the outbox of 3 services in staging. Why?"');
    expect(m.text()).toContain("the oldest for 1 hour.");
  });

  it("one part over while another is still stuck: says both", async () => {
    const m = monitor();
    await m.run(45, { [WALLET]: 14, [TEXTS]: 0 });
    await m.runs(60, 120, { [TEXTS]: 0 });
    expect(m.subjects()).toEqual([
      "Stuck inside Dovo: payments, texts",
      "No longer stuck inside Dovo: payments",
    ]);
    expect(m.sent[1]?.lines.at(-1)).toBe("Still stuck: texts. You get an email when that is over.");
    await m.runs(135, 45 + DAY, { [TEXTS]: 0 });
    // The day counts from the last email, which named what is still stuck.
    expect(m.sent).toHaveLength(2);
    await m.runs(60 + DAY, 120 + DAY, { [TEXTS]: 0 });
    expect(m.subjects().at(-1)).toBe("Still stuck inside Dovo: texts");
  });

  it("one part over in the same run as another gets stuck: one email, both told", async () => {
    const m = monitor();
    await m.run(45, { [WALLET]: 14 });
    await m.runs(60, 105, {});
    await m.run(120, { [TEXTS]: 80 });
    expect(m.subjects()).toEqual(["Stuck inside Dovo: payments", "Stuck inside Dovo: texts"]);
    expect(m.sent[1]?.lines).toContain("No longer stuck: payments.");
    await m.runs(135, 45 + DAY, { [TEXTS]: 80 });
    expect(m.sent).toHaveLength(2);
  });

  it("a part whose sender is not built yet keeps its events by design: no email (user-service's old ones on staging)", async () => {
    const m = monitor();
    const old = -20 * DAY;
    const known = { "user-service": old, "admin-service": old, "reviews-disputes-service": old };
    expect(await m.run(0, known, 19)).toEqual({ stuck: [], told: false });
    await m.runs(15, 2 * DAY, known);
    expect(m.sent).toEqual([]);
  });

  it("analytics-service sends once a day, so a day is not too long for it", async () => {
    const m = monitor();
    await m.runs(0, 25 * 60, { "analytics-service": 0 });
    expect(m.sent).toEqual([]);
    await m.run(25 * 60 + 15, { "analytics-service": 0 });
    expect(m.subjects()).toEqual(["Stuck inside Dovo: reports"]);
  });

  it("a service this monitor has no words for is still told", async () => {
    const m = monitor();
    const row = { service: "new-service", waiting: 1, oldest: START };
    const now = new Date(START.getTime() + DAY * MINUTE);
    const mailer: Mailer = {
      send: (subject, lines) => {
        m.sent.push({ subject, lines });
        return Promise.resolve();
      },
    };
    await watchOutboxes([row], { store: m.store, mailer, now, environment: "staging" });
    expect(m.subjects()).toEqual(["Stuck inside Dovo: new-service"]);
    expect(m.text()).toContain("- new-service: 1 waiting, the oldest for 1 day.");
  });
});

describe("an email about the outboxes is never sent twice", () => {
  it("the state cannot be saved: one a day, and every run says so", async () => {
    const m = monitor();
    m.breaks({ put: (key) => key === "outbox:state" });
    await expect(m.run(45, { [WALLET]: 14 })).rejects.toThrow("KV write failed");
    await m.runs(60, 45 + DAY - 15, { [WALLET]: 14 });
    expect(m.sent).toHaveLength(1);
    m.breaks({});
    await m.run(45 + DAY - 10, { [WALLET]: 14 });
    expect(m.sent).toHaveLength(1);
  });

  it("the store takes no write at all: at most one a quarter of an hour, the run's own pace (D-233)", async () => {
    const m = monitor();
    m.breaks({ put: () => true });
    await m.runs(45, 90, { [WALLET]: 14 });
    expect(m.sent).toHaveLength(4);
  });

  it("an email that failed is tried again on the next run", async () => {
    const m = monitor();
    m.breaks({ mail: true });
    await expect(m.run(45, { [WALLET]: 14 })).rejects.toThrow("send failed");
    m.breaks({});
    await m.runs(60, 600, { [WALLET]: 14 });
    expect(m.sent).toHaveLength(1);
  });

  it("a saved state that cannot be read counts as none", async () => {
    for (const bad of ["{oops", "null", "[]", '{"at":"x","stuck":{"a":null}}', '{"at":1}']) {
      const m = monitor({ "outbox:state": bad });
      await m.runs(45, 300, { [WALLET]: 14 });
      expect(m.subjects()).toEqual(["Stuck inside Dovo: payments"]);
    }
  });

  it("everything stuck at once still fits an email's lines and the store's keys", async () => {
    const m = monitor();
    const all = Object.fromEntries(Object.keys(PARTS).map((service) => [service, -9 * DAY]));
    await m.run(0, all, 1_000_000);
    await m.runs(15, 75, {});
    expect(m.subjects()).toEqual([
      "Stuck inside Dovo: 10 parts",
      "No longer stuck inside Dovo: 10 parts",
    ]);
    // src/mail.ts cuts a line at 200 and turns anything but plain ASCII into "?".
    for (const { subject, lines } of m.sent) {
      for (const line of [subject, ...lines]) expect(line).toMatch(/^[ -~]{1,200}$/);
    }
    // Workers KV takes keys up to 512 bytes.
    for (const key of m.keys) expect(key.length).toBeLessThanOrEqual(512);
  });
});

describe("lookFailed: the look itself stops working", () => {
  it("an hour of failed looks is an email, then one a day at most while it lasts", async () => {
    const m = monitor();
    await m.run(0, {});
    for (let at = 15; at < 60; at += 15) expect(await m.fail(at)).toBe(false);
    expect(await m.fail(60)).toBe(true);
    for (let at = 75; at < DAY; at += 15) expect(await m.fail(at)).toBe(false);
    expect(m.sent).toHaveLength(1);
    for (let at = DAY; at < 3 * DAY; at += 15) await m.fail(at);
    expect(m.sent).toHaveLength(3);
  });

  it("says since when, what it can mean and what to ask", async () => {
    const m = monitor();
    await m.run(0, {});
    await m.fail(60);
    expect(m.sent).toEqual([
      {
        subject: "Cannot check for stuck messages inside Dovo",
        lines: [
          "The parts of Dovo tell each other what happened with small internal messages. Every 15 minutes this monitor checks that none is stuck.",
          "No check has worked since 2026-12-24T10:00:00.000Z (staging), so one that gets stuck now goes unseen.",
          "It can mean that the database does not answer, that the monitor may no longer ask it, or that very many messages wait.",
          'What to do: ask Claude now: "The outbox check of ops-monitor fails in staging. Why?"',
          "You get this email once a day at most, until a check works again.",
        ],
      },
    ]);
    for (const line of m.sent[0]?.lines ?? []) expect(line).toMatch(/^[ -~]{1,200}$/);
  });

  it("a look that never once worked is told too, an hour after the first that failed", async () => {
    const m = monitor();
    expect(await m.fail(0)).toBe(false);
    expect(await m.fail(45)).toBe(false);
    expect(await m.fail(60)).toBe(true);
    expect(await m.fail(75)).toBe(false);
  });

  it("a look that works again ends it: a later failure counts from there", async () => {
    const m = monitor();
    await m.run(0, {});
    await m.fail(60);
    await m.run(75, {});
    expect(await m.fail(120)).toBe(false);
    expect(await m.fail(135)).toBe(true);
  });

  it("a last look or a first failure that cannot be read counts as none", async () => {
    for (const bad of [{ "outbox:last": "{oops" }, { "outbox:first-failed": "yesterday" }]) {
      const m = monitor(bad);
      expect(await m.fail(0)).toBe(false);
      expect(await m.fail(60)).toBe(true);
    }
  });

  it("an email that failed is tried again, and one that went out is not", async () => {
    const m = monitor();
    await m.run(0, {});
    m.breaks({ mail: true });
    await expect(m.fail(60)).rejects.toThrow("send failed");
    m.breaks({});
    expect(await m.fail(75)).toBe(true);
    expect(await m.fail(90)).toBe(false);
  });
});

describe("outboxReport (the weekly report's lines)", () => {
  it("nothing stuck: one line, with when it last looked", async () => {
    const m = monitor();
    await m.run(45, { [WALLET]: 40 });
    expect(await m.report()).toEqual({
      clean: true,
      lines: ["- internal messages between Dovo's parts: none stuck at 2026-12-24T10:45:00.000Z"],
    });
  });

  it("a stuck part needs a look", async () => {
    const m = monitor();
    await m.run(45, { [WALLET]: 0 });
    expect(await m.report()).toEqual({
      clean: false,
      lines: [
        "- STUCK: 3 internal messages of payments (wallet-payments-service) since 2026-12-24",
      ],
    });
  });

  it("a part whose sender is not built yet is named as known, and is all clear", async () => {
    const m = monitor();
    await m.run(45, { "user-service": -5 * DAY }, 19);
    expect(await m.report()).toEqual({
      clean: true,
      lines: [
        "- internal messages between Dovo's parts: none stuck at 2026-12-24T10:45:00.000Z",
        "- known: 19 internal messages of customer accounts (user-service) wait since 2026-12-19; the part that sends them is not built yet",
      ],
    });
  });

  it("the look has stopped, or its result cannot be read: needs a look", async () => {
    const m = monitor();
    await m.run(0, {});
    const later = new Date(START.getTime() + 61 * MINUTE);
    const stopped = await outboxReport({ store: m.store, now: later });
    expect(stopped.clean).toBe(false);
    expect(stopped.lines).toEqual([
      "- internal messages between Dovo's parts: last checked 2026-12-24T10:00:00.000Z (it should be every 15 minutes)",
    ]);
    const unread = ["- internal messages between Dovo's parts: could not be read"];
    for (const bad of ["{oops", "null", '{"at":"2026-12-24T10:00:00.000Z"}']) {
      expect(await monitor({ "outbox:last": bad }).report()).toEqual({
        clean: false,
        lines: unread,
      });
    }
    const broken: Store = { ...m.store, get: () => Promise.reject(new Error("KV read failed")) };
    expect(await outboxReport({ store: broken, now: START })).toEqual({
      clean: false,
      lines: unread,
    });
  });

  it("never checked: needs a look, since the first is due within a quarter of an hour", async () => {
    expect(await monitor().report()).toEqual({
      clean: false,
      lines: ["- internal messages between Dovo's parts: not checked yet"],
    });
  });
});

describe("the list of parts", () => {
  it("is the services the database function names (0055)", () => {
    const named = [...migration.matchAll(/select '([a-z-]+)', count/g)].map((match) => match[1]);
    expect(named).toHaveLength(13);
    expect(Object.keys(PARTS).sort()).toEqual(named.sort());
  });

  it("calls a sender not built only while the service has no src/publisher.ts: when one is built, take its `noSender` off", () => {
    const built = Object.keys(import.meta.glob("../../../../services/*/src/publisher.ts")).map(
      (path) => path.split("/").at(-3),
    );
    expect(built.length).toBeGreaterThan(5);
    const without = Object.keys(PARTS).filter((service) => !built.includes(service));
    const marked = Object.keys(PARTS).filter((service) => PARTS[service]?.noSender === true);
    expect(marked).toEqual(without);
  });
});
