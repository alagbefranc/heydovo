import { describe, expect, it } from "vitest";

import { storeDays } from "../src/store-days";

/**
 * A store's calendar days in its own zone (src/store-days.ts; the owner, 2026-12-23). The expected
 * instants are written out by hand from the zones' own offsets, both daylight-saving days included.
 */
const HOUR = 3_600_000;
const span = (timezone: string, date: string) => {
  const days = storeDays(timezone);
  return [days.start(date).toISOString(), days.end(date).toISOString()];
};

describe("a store's day: from midnight to midnight in its own zone", () => {
  it.each([
    [
      "Toronto, winter",
      "America/Toronto",
      "2026-12-01",
      "2026-12-01T05:00:00.000Z",
      "2026-12-02T04:59:59.999Z",
    ],
    [
      "Toronto, summer",
      "America/Toronto",
      "2026-07-01",
      "2026-07-01T04:00:00.000Z",
      "2026-07-02T03:59:59.999Z",
    ],
    [
      "Toronto, the year's last day",
      "America/Toronto",
      "2026-12-31",
      "2026-12-31T05:00:00.000Z",
      "2027-01-01T04:59:59.999Z",
    ],
    [
      "Toronto, a leap day",
      "America/Toronto",
      "2028-02-29",
      "2028-02-29T05:00:00.000Z",
      "2028-03-01T04:59:59.999Z",
    ],
    [
      "Halifax",
      "America/Halifax",
      "2026-12-01",
      "2026-12-01T04:00:00.000Z",
      "2026-12-02T03:59:59.999Z",
    ],
    [
      "St. John's, a half-hour zone",
      "America/St_Johns",
      "2026-12-01",
      "2026-12-01T03:30:00.000Z",
      "2026-12-02T03:29:59.999Z",
    ],
    ["UTC", "UTC", "2026-12-01", "2026-12-01T00:00:00.000Z", "2026-12-01T23:59:59.999Z"],
    [
      "east of UTC",
      "Asia/Tokyo",
      "2026-12-01",
      "2026-11-30T15:00:00.000Z",
      "2026-12-01T14:59:59.999Z",
    ],
  ])("%s", (_, timezone, date, start, end) => {
    expect(span(timezone, date)).toEqual([start, end]);
  });

  it.each([
    // Clocks go forward at 2:00 on 8 March 2026: 23 hours.
    [
      "Toronto, spring",
      "America/Toronto",
      "2026-03-08",
      "2026-03-08T05:00:00.000Z",
      "2026-03-09T03:59:59.999Z",
      23,
    ],
    [
      "St. John's, spring",
      "America/St_Johns",
      "2026-03-08",
      "2026-03-08T03:30:00.000Z",
      "2026-03-09T02:29:59.999Z",
      23,
    ],
    // Clocks go back at 2:00 on 1 November 2026: 25 hours.
    [
      "Toronto, autumn",
      "America/Toronto",
      "2026-11-01",
      "2026-11-01T04:00:00.000Z",
      "2026-11-02T04:59:59.999Z",
      25,
    ],
    [
      "Halifax, autumn",
      "America/Halifax",
      "2026-11-01",
      "2026-11-01T03:00:00.000Z",
      "2026-11-02T03:59:59.999Z",
      25,
    ],
  ])("the day the clocks change: %s", (_, timezone, date, start, end, hours) => {
    expect(span(timezone, date)).toEqual([start, end]);
    expect(Date.parse(end) + 1 - Date.parse(start)).toBe(hours * HOUR);
  });

  it("where the clocks go forward at midnight, the day starts at 1:00", () => {
    // Beirut, 29 March 2026: 00:00 becomes 01:00, so its first instant is 22:00 UTC the day before.
    expect(span("Asia/Beirut", "2026-03-29")).toEqual([
      "2026-03-28T22:00:00.000Z",
      "2026-03-29T20:59:59.999Z",
    ]);
  });

  it("every day of two years, in zones from UTC-11 to UTC+14: no gap, no overlap, its own date", () => {
    for (const timezone of [
      "America/Toronto",
      "America/Halifax",
      "America/St_Johns",
      "America/Winnipeg",
      "America/Vancouver",
      "Pacific/Pago_Pago",
      "Pacific/Kiritimati",
    ]) {
      const days = storeDays(timezone);
      const local = new Intl.DateTimeFormat("en-CA", {
        timeZone: timezone,
        dateStyle: "short",
        timeStyle: "medium",
        hourCycle: "h23",
      });
      let next = days.start("2026-01-01");
      for (let at = Date.UTC(2026, 0, 1); at < Date.UTC(2028, 0, 1); at += 24 * HOUR) {
        const date = new Date(at).toISOString().slice(0, 10);
        const [start, end] = [days.start(date), days.end(date)];
        expect(+start, `${timezone} ${date}`).toBe(+next);
        // The clock on the store's wall: midnight, then a millisecond before the next one.
        const [day, clock] = local.format(start).split(", ");
        expect([day, clock], `${timezone} ${date}`).toEqual([date, "00:00:00"]);
        expect(local.format(end), `${timezone} ${date}`).toBe(`${date}, 23:59:59`);
        next = new Date(+end + 1);
      }
    }
  });

  it("a zone the runtime does not know is an error, never another zone", () => {
    expect(() => storeDays("America/Nowhere")).toThrow(RangeError);
  });

  // Before standard time (1895) Toronto's clock was 5:17:32 behind UTC. The first and last dates of
  // all, 0001-01-01 and 9999-12-31, reach a year Postgres does not take: refused, never wrong.
  it.each([
    ["0001-01-02", "0001-01-02T05:17:32.000Z", "0001-01-03T05:17:31.999Z"],
    ["0099-12-31", "0099-12-31T05:17:32.000Z", "0100-01-01T05:17:31.999Z"],
    ["1899-12-31", "1899-12-31T05:00:00.000Z", "1900-01-01T04:59:59.999Z"],
    ["9999-12-30", "9999-12-30T05:00:00.000Z", "9999-12-31T04:59:59.999Z"],
  ])("a far date, %s, starts and ends at midnight there too", (date, start, end) => {
    expect(span("America/Toronto", date)).toEqual([start, end]);
  });

  it("the date there at an instant, and days either side of it", () => {
    const days = storeDays("America/Toronto");
    const evening = Date.parse("2027-01-01T04:59:59.999Z");
    expect(days.date(evening)).toBe("2026-12-31");
    expect(days.date(evening + 1)).toBe("2027-01-01");
    expect(days.date(evening, 1)).toBe("2027-01-01");
    expect(days.date(evening, -31)).toBe("2026-11-30");
    // Across both changes of the clocks: whole dates, never 24 hours at a time.
    expect(days.date(Date.parse("2026-11-02T04:30:00.000Z"), -1)).toBe("2026-10-31");
    expect(days.date(Date.parse("2026-03-09T03:30:00.000Z"), 1)).toBe("2026-03-09");
  });
});
