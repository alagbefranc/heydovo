import { DAY_MS } from "./deps";

const HOUR_MS = 3_600_000;

/**
 * A store's calendar days in its own timezone (the owner, 2026-12-23): a day runs from midnight on
 * the store's clock to the millisecond before the next one, so 23 or 25 hours on the days the clocks
 * change. Used for what a store reads of its own sales, never for the payout run (src/vendors.ts).
 * An unknown timezone throws: figures cut in another one would be wrong without saying so.
 */
export function storeDays(timezone: string) {
  const format = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "numeric",
    day: "numeric",
  });
  /** The date on the store's clock at an instant, as that date's midnight UTC (to compare dates). */
  const dateAt = (instant: number): number => {
    const part = (type: string) =>
      Number(format.formatToParts(instant).find((p) => p.type === type)?.value);
    // Not Date.UTC, which reads the years 0 to 99 as 1900 to 1999.
    return new Date(0).setUTCFullYear(part("year"), part("month") - 1, part("day"));
  };
  /**
   * The first instant of a date there. Clocks are at most 14 hours ahead of UTC and 12 behind, so
   * the date begins within these bounds; halving them finds the millisecond, whatever the offset
   * does that day.
   */
  const startOf = (date: number): number => {
    let before = date - 15 * HOUR_MS;
    let from = date + 13 * HOUR_MS;
    while (from - before > 1) {
      const middle = Math.floor((before + from) / 2);
      if (dateAt(middle) < date) before = middle;
      else from = middle;
    }
    return from;
  };
  const utcMidnight = (date: string) => Date.parse(`${date}T00:00:00.000Z`);
  return {
    /** The date there (YYYY-MM-DD) at an instant, or that many days after it. */
    date: (instant: number, after = 0) =>
      new Date(dateAt(instant) + after * DAY_MS).toISOString().slice(0, 10),
    /** Midnight at the start of a date (YYYY-MM-DD). */
    start: (date: string) => new Date(startOf(utcMidnight(date))),
    /** The last millisecond of a date: the next date's start less one. */
    end: (date: string) => new Date(startOf(utcMidnight(date) + DAY_MS) - 1),
  };
}
