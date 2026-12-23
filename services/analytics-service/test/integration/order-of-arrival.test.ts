import { env } from "cloudflare:workers";
import { inject, beforeEach, describe, expect, it } from "vitest";

import { uuidv7 } from "../../src/lib/ids";
import { createReports } from "../../src/metrics";
import { pseudonymiserFrom } from "../../src/pseudonym";
import {
  absorbed,
  cancelled,
  closed,
  confirmed,
  connect,
  counts,
  DAY,
  declined,
  drafted,
  HOUR,
  ids,
  MINUTE,
  overCapCancelled,
  refunded,
  registered,
  take,
  updated,
  verified,
  wholeOrder,
  wipe,
} from "./helpers";
import type { Event } from "./helpers";

/**
 * Queues deliver at least once and in any order (docs/SYSTEM_DESIGN.md point 13): however the same
 * events arrive, every report must say what it says when they arrive once and in order.
 */

const { skip } = inject("integration");
const NOW = Date.parse("2027-04-01T12:00:00.000Z");
const START = Date.UTC(2027, 2, 1, 17);
const MONTH = { from: "2027-03-01", to: "2027-03-31" };

const reports = createReports({
  connect,
  pseudonymise: pseudonymiserFrom(env as unknown as Record<string, unknown>),
  now: () => NOW,
});

const everyReport = async (vendorId: string) => ({
  orders: await reports.orders(MONTH, "day"),
  customers: await reports.customers(MONTH),
  onboarding: await reports.onboarding(MONTH),
  confirmations: await reports.confirmations(MONTH),
  vendorAnswers: await reports.vendorAnswers(MONTH),
  oneVendor: await reports.vendorAnswers(MONTH, vendorId),
  refunds: await reports.refunds(MONTH),
  overCap: await reports.overCap(MONTH),
  rows: await counts(),
});

/**
 * A month's worth of everything this service keeps: a confirmation and a cancellation sent twice
 * with different contents among it, and one person who then closes their account.
 */
function month(vendorId: string): { events: Event[]; closing: Event } {
  const [ada, bo, gone] = [uuidv7(), uuidv7(), uuidv7()];
  const first = ids({ userId: ada, vendorId });
  const second = ids({ userId: ada, vendorId });
  const other = ids({ userId: bo });
  const refused = ids({ userId: bo, vendorId });
  const lapsed = ids({ userId: ada, vendorId });
  const overCap = ids({ userId: bo });
  const erased = ids({ userId: gone, vendorId });
  const events = [
    registered(ada, START),
    updated(ada, ["firstName"], START + MINUTE),
    updated(ada, ["addresses"], START + 2 * MINUTE),
    verified(ada, START + 3 * MINUTE),
    ...wholeOrder(first, START + HOUR, 2500),
    refunded(first, START + 5 * HOUR, 300),
    registered(bo, START + DAY),
    verified(bo, START + DAY + MINUTE),
    ...wholeOrder(other, START + DAY + HOUR, 1999),
    absorbed(other, START + DAY + HOUR + 30 * MINUTE, 650),
    registered(gone, START + 2 * DAY),
    updated(gone, ["firstName", "addresses"], START + 2 * DAY + MINUTE),
    verified(gone, START + 2 * DAY + 2 * MINUTE),
    ...wholeOrder(erased, START + 2 * DAY + HOUR, 4100),
    ...wholeOrder(second, START + 4 * DAY, 1200),
    drafted(refused, START + 5 * DAY),
    confirmed(refused, START + 5 * DAY + MINUTE),
    declined(refused, START + 5 * DAY + 2 * MINUTE),
    drafted(lapsed, START + 6 * DAY),
    confirmed(lapsed, START + 6 * DAY + MINUTE),
    cancelled(lapsed, START + 6 * DAY + 11 * MINUTE, "system"),
    cancelled(lapsed, START + 6 * DAY + 12 * MINUTE, "user"),
    confirmed(second, START + 4 * DAY + 3 * MINUTE, 7700),
    ...wholeOrder(overCap, START + 7 * DAY).slice(0, 3),
    overCapCancelled(overCap, START + 7 * DAY + 40 * MINUTE),
    cancelled(overCap, START + 7 * DAY + 40 * MINUTE, "system"),
  ];
  return { events, closing: closed(gone, START + 9 * DAY) };
}

/** The same shuffle every run for a seed, so a failure can be run again (mulberry32). */
function shuffled<T>(items: readonly T[], seed: number): T[] {
  let state = seed;
  const random = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
  const out = [...items];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j] as T, out[i] as T];
  }
  return out;
}

describe.skipIf(skip !== undefined)(`the order events arrive in ${skip ?? ""}`, () => {
  beforeEach(wipe);
  const vendorId = uuidv7();
  // An erased person's late events are dropped (§22), so the closing comes last in every arrival;
  // privacy.test.ts has what comes after it.
  const { events, closing } = month(vendorId);

  it("changes no report: in order, backwards, shuffled, each one repeated", async () => {
    await take([...events, closing]);
    const inOrder = await everyReport(vendorId);
    // The month is not empty: a comparison of nothing with nothing would always hold.
    expect(inOrder.orders.totals).toMatchObject({ confirmed: 7, completed: 4, gmvCents: 9799 });
    expect(inOrder.customers).toMatchObject({ customers: 2, ordersWithoutPerson: 1 });
    expect(inOrder.onboarding.steps[0]).toMatchObject({ reached: 2 });
    expect(inOrder.overCap).toHaveLength(2);

    const arrivals: [string, Event[]][] = [
      ["backwards", [...events].reverse()],
      ["every event twice", events.flatMap((e) => [e, e])],
      ["the whole month again", [...events, ...events]],
      ...Array.from({ length: 12 }, (_, i): [string, Event[]] => [
        `shuffled with repeats, seed ${String(i + 1)}`,
        shuffled([...events, ...shuffled(events, i + 100).slice(0, 12)], i + 1),
      ]),
    ];
    for (const [how, arrival] of arrivals) {
      await wipe();
      await take([...arrival, closing, closing]);
      expect(await everyReport(vendorId), how).toEqual(inOrder);
    }
  });

  it("changes no report when they arrive at the same time", async () => {
    await take([...events, closing]);
    const inOrder = await everyReport(vendorId);
    await wipe();
    const lanes = shuffled(events, 7);
    await Promise.all([0, 1, 2, 3].map((lane) => take(lanes.filter((_, i) => i % 4 === lane))));
    await take([closing]);
    expect(await everyReport(vendorId)).toEqual(inOrder);
  });

  it("puts a late event in the day it happened, not the day it came", async () => {
    const o = ids();
    const [draft, confirm, accept, complete] = wholeOrder(o, START);
    await take([draft, confirm, accept] as Event[]);
    const day = { from: "2027-03-01", to: "2027-03-01" };
    expect((await reports.orders(day, "day")).totals.completed).toBe(0);
    await take([complete] as Event[]);
    expect((await reports.orders(day, "day")).totals).toMatchObject({
      completed: 1,
      gmvCents: 2000,
    });
  });
});
