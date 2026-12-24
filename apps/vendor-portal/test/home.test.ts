import { describe, expect, it } from "vitest";

import {
  clockText,
  doorOf,
  doorText,
  homeOrders,
  newOrders,
  readEarnings,
  weekPeriod,
  zoneOf,
  dayText,
} from "../src/lib/home";
import type { OrderStatus, VendorOrder } from "../src/lib/orders";
import type { StoreSummary } from "../src/lib/vendor";

/**
 * Toronto: its winter offset (UTC-5) is the same in every release of the time zone data. Winnipeg's
 * is not (tzdata 2026e has it stay on UTC-5 all year), so a fixed instant there would test the
 * machine's data, not these rules.
 */
const TORONTO = "America/Toronto";
/** Wednesday 23 December 2026, 14:00 in Toronto. */
const WED_2PM = Date.parse("2026-12-23T19:00:00Z");
const at = (iso: string): number => Date.parse(iso);

const store = (over: Partial<StoreSummary> = {}): StoreSummary => ({
  name: "Corner Market",
  status: "approved",
  kind: "product",
  city: "Toronto",
  paused: false,
  hasHours: true,
  categories: ["groceries"],
  since: undefined,
  places: 1,
  place: {
    id: "0190a1b2-0000-7000-8000-000000000002",
    timezone: TORONTO,
    hours: [{ weekday: 3, opens: "09:00", closes: "20:00" }],
    closures: [],
  },
  isOwner: true,
  ...over,
});
const withHours = (
  hours: { weekday: number; opens: string; closes: string }[],
  closures: { startsAt: string; endsAt: string }[] = [],
): StoreSummary => store({ place: { id: "p", timezone: TORONTO, hours, closures } });

describe("doorOf: is the store taking orders now (vendor-service's own search rule)", () => {
  it("is open until today's closing time, in the store's own time zone", () => {
    expect(doorOf(store(), WED_2PM)).toEqual({ kind: "open", until: "20:00" });
  });

  it("opens on the minute and closes on the minute", () => {
    expect(doorOf(store(), at("2026-12-23T13:59:00Z")).kind).toBe("closed");
    expect(doorOf(store(), at("2026-12-23T14:00:00Z")).kind).toBe("open");
    expect(doorOf(store(), at("2026-12-24T00:59:00Z")).kind).toBe("open");
    expect(doorOf(store(), at("2026-12-24T01:00:00Z")).kind).toBe("closed");
  });

  it("reads the weekday in the store's zone, not UTC's (Sunday is 0)", () => {
    // Saturday 23:30 in Toronto is already Sunday in UTC.
    const sat = withHours([{ weekday: 6, opens: "18:00", closes: "23:59" }]);
    expect(doorOf(sat, at("2026-12-27T04:30:00Z"))).toEqual({ kind: "open", until: "23:59" });
    const sun = withHours([{ weekday: 0, opens: "10:00", closes: "12:00" }]);
    expect(doorOf(sun, at("2026-12-27T16:00:00Z")).kind).toBe("open");
  });

  it("takes the shift it is in, of two in a day", () => {
    const split = withHours([
      { weekday: 3, opens: "09:00", closes: "12:00" },
      { weekday: 3, opens: "13:00", closes: "18:00" },
    ]);
    expect(doorOf(split, WED_2PM)).toEqual({ kind: "open", until: "18:00" });
    expect(doorOf(split, at("2026-12-23T17:30:00Z")).kind).toBe("closed");
  });

  it("is closed during a closure, and with no hours at all", () => {
    const closed = withHours(
      [{ weekday: 3, opens: "09:00", closes: "20:00" }],
      [{ startsAt: "2026-12-23T19:00:00Z", endsAt: "2026-12-23T21:00:00Z" }],
    );
    expect(doorOf(closed, WED_2PM).kind).toBe("closed");
    expect(doorOf(closed, at("2026-12-23T21:00:00Z")).kind).toBe("open");
    expect(doorOf(withHours([]), WED_2PM).kind).toBe("closed");
    expect(doorOf(store({ place: undefined }), WED_2PM).kind).toBe("closed");
  });

  it("a pause wins over the hours, whoever set it; an unapproved store is not open yet", () => {
    expect(doorOf(store({ paused: true }), WED_2PM).kind).toBe("paused");
    expect(doorOf(store({ status: "paused" }), WED_2PM).kind).toBe("paused");
    expect(doorOf(store({ status: "under_review" }), WED_2PM).kind).toBe("notOpen");
    expect(doorOf(store({ status: "applied", paused: true }), WED_2PM).kind).toBe("notOpen");
    expect(doorOf(store({ status: "closed" }), WED_2PM).kind).toBe("closed");
  });
});

describe("doorText and clockText", () => {
  it("says until when, in each language's own clock, never split over two lines", () => {
    expect(clockText("20:00", "en")).toBe("8:00\u00a0p.m.");
    expect(clockText("20:00", "fr")).toBe("20\u00a0h\u00a000");
    expect(doorText({ kind: "open", until: "20:00" }, "en")).toBe("Open until 8:00\u00a0p.m.");
    expect(doorText({ kind: "open", until: "20:00" }, "fr")).toBe(
      "Ouvert jusqu'à 20\u00a0h\u00a000",
    );
  });

  it("calls 23:59 midnight, as the hours step saves a 12 am closing", () => {
    expect(doorText({ kind: "open", until: "23:59" }, "en")).toBe("Open until midnight");
    expect(doorText({ kind: "open", until: "23:59" }, "fr")).toBe("Ouvert jusqu'à minuit");
  });

  it("names the other states", () => {
    expect(doorText({ kind: "closed" }, "en")).toBe("Closed now");
    expect(doorText({ kind: "paused" }, "en")).toBe("Paused");
    expect(doorText({ kind: "notOpen" }, "en")).toBe("Not open yet");
  });
});

describe("zoneOf: whose days the wallet is asked for", () => {
  it("is the store's own zone", () => {
    expect(zoneOf(store())).toBe(TORONTO);
  });

  it("is UTC when the store's cannot be read: never this device's", () => {
    // A device ahead of the store is already in a week, or a month, the store has not reached.
    const device = process.env["TZ"];
    process.env["TZ"] = "Asia/Tokyo";
    try {
      expect(zoneOf(store({ place: undefined }))).toBe("UTC");
      // 08:00 on Monday 28 December in Tokyo, 23:00 on Sunday in UTC.
      const { from, to } = weekPeriod(zoneOf(store({ place: undefined })), at("2026-12-27T23:00Z"));
      expect([from, to]).toEqual(["2026-12-21", "2026-12-27"]);
    } finally {
      if (device === undefined) delete process.env["TZ"];
      else process.env["TZ"] = device;
    }
  });
});

describe("weekPeriod: Monday to today, on the store's own calendar (D-220)", () => {
  it("starts on the store's Monday", () => {
    expect(weekPeriod(TORONTO, WED_2PM)).toEqual({ from: "2026-12-21", to: "2026-12-23" });
  });

  it("ends on the store's today late in its evening, when UTC says tomorrow", () => {
    // 23:30 on Wednesday in Toronto is 04:30 on Thursday in UTC.
    expect(weekPeriod(TORONTO, at("2026-12-24T04:30:00Z"))).toEqual({
      from: "2026-12-21",
      to: "2026-12-23",
    });
    expect(weekPeriod(TORONTO, at("2026-12-24T05:00:00Z")).to).toBe("2026-12-24");
  });

  it("keeps Sunday in the week that is ending, also once UTC says Monday", () => {
    expect(weekPeriod(TORONTO, at("2026-12-27T20:00:00Z")).from).toBe("2026-12-21");
    expect(weekPeriod(TORONTO, at("2026-12-28T04:59:00Z"))).toEqual({
      from: "2026-12-21",
      to: "2026-12-27",
    });
    expect(weekPeriod(TORONTO, at("2026-12-28T14:00:00Z")).from).toBe("2026-12-28");
  });

  it("crosses a month and a year", () => {
    expect(weekPeriod(TORONTO, at("2027-01-01T18:00:00Z")).from).toBe("2026-12-28");
  });
});

describe("readEarnings: the wallet's figures for the week", () => {
  const answer = {
    period: { from: "2026-12-21", to: "2026-12-23" },
    salesCents: 128_460,
    commissionCents: 6_423,
    refundsCents: 1_000,
    taxCollectedCents: 15_415,
    paidCents: 0,
    heldCents: 0,
    inDisputeCents: 0,
  };

  it("keeps sales, tax, the fee and refunds, and what is left to the store, tax included", () => {
    expect(readEarnings(answer)).toEqual({
      salesCents: 128_460,
      taxCents: 15_415,
      feeCents: 6_423,
      refundsCents: 1_000,
      earnedCents: 136_452,
    });
    // A manager's answer has no `paidCents` (D-220); nothing here reads it.
    expect(readEarnings({ ...answer, paidCents: undefined })?.earnedCents).toBe(136_452);
  });

  it("comes to nothing when a taxed sale is refunded in full: a refund holds its tax (D-220)", () => {
    const sale = { salesCents: 4_000, taxCollectedCents: 520, commissionCents: 200 };
    expect(readEarnings({ ...answer, ...sale, refundsCents: 4_320 })?.earnedCents).toBe(0);
  });

  it("refuses anything but whole cents, never a half-read amount", () => {
    expect(readEarnings({ ...answer, salesCents: "128460" })).toBeUndefined();
    expect(readEarnings({ ...answer, commissionCents: 64.23 })).toBeUndefined();
    expect(readEarnings({ ...answer, refundsCents: undefined })).toBeUndefined();
    expect(readEarnings({ ...answer, taxCollectedCents: undefined })).toBeUndefined();
    expect(readEarnings(null)).toBeUndefined();
  });
});

describe("homeOrders: what Home lists", () => {
  let n = 0;
  const order = (status: OrderStatus, createdAt: string, deadline?: string): VendorOrder => {
    n += 1;
    return {
      orderId: `o${String(n)}`,
      ref: `D${String(1000 + n)}`,
      status,
      fulfilment: "pickup",
      firstName: undefined,
      items: [{ qty: 1, name: "Puna yam" }],
      subtotalCents: 1250,
      createdAt,
      acceptDeadline: deadline,
      readyAt: undefined,
      lastAction: undefined,
    };
  };
  const today = "2026-12-23T17:00:00Z";
  const yesterday = "2026-12-22T17:00:00Z";

  it("counts the orders waiting to be accepted", () => {
    expect(
      newOrders([order("CONFIRMED", today), order("PREPARING", today), order("CONFIRMED", today)]),
    ).toBe(2);
    expect(newOrders([])).toBe(0);
  });

  it("puts new orders first, then work in hand, then what finished today", () => {
    const done = order("COLLECTED", today);
    const ready = order("READY", today);
    const preparing = order("PREPARING", today);
    const fresh = order("CONFIRMED", today, "2026-12-23T18:00:00Z");
    expect(homeOrders([done, ready, preparing, fresh], WED_2PM, TORONTO)).toEqual([
      fresh,
      preparing,
      ready,
      done,
    ]);
  });

  it("keeps yesterday's unfinished work and drops yesterday's finished orders", () => {
    const open = order("PREPARING", yesterday);
    expect(homeOrders([open, order("COLLECTED", yesterday)], WED_2PM, TORONTO)).toEqual([open]);
  });

  it("goes by the store's own day, not the device's or UTC's", () => {
    // 23:30 on Tuesday in Toronto is Wednesday in UTC: still yesterday for the store.
    expect(homeOrders([order("COLLECTED", "2026-12-23T04:30:00Z")], WED_2PM, TORONTO)).toEqual([]);
  });

  it("shows at most six", () => {
    const many = Array.from({ length: 9 }, () => order("CONFIRMED", today));
    expect(homeOrders(many, WED_2PM, TORONTO)).toHaveLength(6);
  });
});

describe("dayText", () => {
  it("starts with a capital in both languages: it stands alone under the headline", () => {
    const at = Date.parse("2026-12-23T17:00:00Z");
    expect(dayText("America/Toronto", at, "en")).toBe("Wednesday, December 23");
    expect(dayText("America/Toronto", at, "fr")).toBe("Mercredi 23 décembre");
  });
});
