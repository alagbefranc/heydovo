/**
 * When a review item is due (docs/ALGORITHMS.md §18): `not_me` and `sim_change` within 4 business
 * hours, a chargeback 3 days before Stripe's evidence deadline. §18 names no time for the others:
 * chosen here [CONFIRM], the ones that keep someone from paying or selling as the security kinds,
 * a photo refund one business day.
 */

/** Monday to Friday, 09:00 to 17:00 in Toronto [CONFIRM]; shortcut: no statutory holidays yet. */
const ZONE = "America/Toronto";
const OPENS = 9;
const CLOSES = 17;

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const HOURS_TO_ANSWER = {
  not_me: 4,
  sim_change: 4,
  inactive_reset: 4,
  vendor_command_lock: 4,
  photo_refund_review: CLOSES - OPENS,
} as const;

export type TimedKind = keyof typeof HOURS_TO_ANSWER;

const clock = new Intl.DateTimeFormat("en-CA", {
  timeZone: ZONE,
  hourCycle: "h23",
  year: "numeric",
  month: "numeric",
  day: "numeric",
  hour: "numeric",
  minute: "numeric",
  second: "numeric",
});

/** How far the wall clock in Toronto is from UTC at `ms`. */
function offsetAt(ms: number): number {
  const part: Record<string, number> = {};
  for (const { type, value } of clock.formatToParts(ms)) part[type] = Number(value);
  const local = Date.UTC(
    part["year"] ?? 0,
    (part["month"] ?? 1) - 1,
    part["day"] ?? 1,
    part["hour"] ?? 0,
    part["minute"] ?? 0,
    part["second"] ?? 0,
  );
  return local - Math.floor(ms / 1000) * 1000;
}

/** `from` plus business hours. A time outside them counts from the next opening. */
export function addBusinessHours(from: Date, hours: number): Date {
  // Midnight of the local day, as if the local date were a UTC one.
  const localNow = from.getTime() + offsetAt(from.getTime());
  let day = Math.floor(localNow / DAY) * DAY;
  let left = hours * HOUR;
  let at = from.getTime();
  for (;;) {
    const weekday = new Date(day).getUTCDay();
    if (weekday !== 0 && weekday !== 6) {
      // The clocks change at 02:00, so the offset in the early morning holds for the working day.
      const offset = offsetAt(day + OPENS * HOUR);
      const closes = day + CLOSES * HOUR - offset;
      const start = Math.max(at, day + OPENS * HOUR - offset);
      if (start + left <= closes) return new Date(start + left);
      if (start < closes) left -= closes - start;
    }
    day += DAY;
    at = 0;
  }
}

export function itemDueAt(kind: TimedKind, openedAt: Date): Date {
  return addBusinessHours(openedAt, HOURS_TO_ANSWER[kind]);
}

/** Three days before Stripe's deadline, and never before the item was opened. */
export function chargebackDueAt(openedAt: Date, evidenceDueAt: Date): Date {
  return new Date(Math.max(openedAt.getTime(), evidenceDueAt.getTime() - 3 * DAY));
}
