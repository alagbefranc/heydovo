/**
 * Home once the store is open (D-208): whether it is taking orders now, what is waiting, and the
 * week's money. Plain rules, no React; every service checks its own again.
 */
import { type Lang, MESSAGES, fill } from "./i18n";
import { type VendorOrder, tabOf } from "./orders";
import type { StoreSummary } from "./vendor";

const DAY_MS = 86_400_000;
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/**
 * Whose days the wallet is asked for: the store's, which it counts in (D-220), or UTC's when the
 * store's zone cannot be read. Never this device's: one ahead of the store is already in a week or a
 * month the store has not reached.
 */
export const zoneOf = (store: StoreSummary): string => store.place?.timezone ?? "UTC";

/** A moment on the store's own wall clock. */
export function localAt(
  timezone: string,
  now: number,
): { date: string; weekday: number; time: string } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const of = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((p) => p.type === type)?.value ?? "";
  return {
    date: `${of("year")}-${of("month")}-${of("day")}`,
    weekday: WEEKDAYS.indexOf(of("weekday").replace(".", "")),
    time: `${of("hour")}:${of("minute")}`,
  };
}

export type Door =
  { kind: "open"; until: string } | { kind: "closed" } | { kind: "paused" } | { kind: "notOpen" };

/**
 * Whether customers can find the store now: the rule of vendor-service's search (approved, not
 * paused, inside one of today's ranges in the store's zone, outside every closure).
 */
export function doorOf(store: StoreSummary, now: number): Door {
  if (store.status === "paused") return { kind: "paused" };
  if (store.status === "closed") return { kind: "closed" };
  if (store.status !== "approved") return { kind: "notOpen" };
  if (store.paused) return { kind: "paused" };
  const { place } = store;
  if (place === undefined) return { kind: "closed" };
  const shut = place.closures.some(
    (c) => Date.parse(c.startsAt) <= now && now < Date.parse(c.endsAt),
  );
  if (shut) return { kind: "closed" };
  const { weekday, time } = localAt(place.timezone, now);
  const range = place.hours.find(
    (h) => h.weekday === weekday && h.opens <= time && time < h.closes,
  );
  return range === undefined ? { kind: "closed" } : { kind: "open", until: range.closes };
}

export const LOCALE: Readonly<Record<Lang, string>> = { en: "en-CA", fr: "fr-CA" };
/** Intl's own spaces (narrow or not) as the U+00A0 the rest of the copy uses. */
export const nbsp = (text: string): string => text.replace(/[\s\u202f]+/g, "\u00a0");

/** "20:00" as "8:00 p.m." or "20 h 00". */
export function clockText(time: string, lang: Lang): string {
  return nbsp(
    new Intl.DateTimeFormat(LOCALE[lang], {
      timeZone: "UTC",
      hour: "numeric",
      minute: "2-digit",
    }).format(new Date(`2026-01-01T${time}:00Z`)),
  );
}

/** The state under the store's name: "Open until 8:00 p.m.". */
export function doorText(door: Door, lang: Lang): string {
  const t = MESSAGES[lang];
  if (door.kind === "paused") return t.pillPaused;
  if (door.kind === "notOpen") return t.pillNotOpen;
  if (door.kind === "closed") return t.pillClosed;
  // The hours step saves a 12 am closing as 23:59 (D-191).
  const until = door.until === "23:59" ? t.midnight : clockText(door.until, lang);
  return fill(t.pillOpenUntil, { time: until });
}

/** Today in the store's zone, alone on its line: "Wednesday, December 23", "Mercredi 23 décembre". */
export function dayText(timezone: string | undefined, now: number, lang: Lang): string {
  const text = new Intl.DateTimeFormat(LOCALE[lang], {
    ...(timezone === undefined ? {} : { timeZone: timezone }),
    weekday: "long",
    month: "long",
    day: "numeric",
  }).format(now);
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** When something was sent, on this device's clock: "December 20 at 10:12 a.m.". */
export function sentText(at: string, lang: Lang): string {
  return new Intl.DateTimeFormat(LOCALE[lang], {
    month: "long",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(Date.parse(at));
}

/**
 * This week so far, for the wallet's `getVendorEarnings`, which cuts its days at midnight in the
 * store's own zone (D-220): from the store's Monday to its today.
 */
export function weekPeriod(timezone: string, now: number): { from: string; to: string } {
  const { date, weekday } = localAt(timezone, now);
  const monday = Date.parse(`${date}T00:00:00Z`) - ((weekday + 6) % 7) * DAY_MS;
  return { from: new Date(monday).toISOString().slice(0, 10), to: date };
}

export interface Earnings {
  salesCents: number;
  /** The tax the store collected on them. */
  taxCents: number;
  feeCents: number;
  /** What refunds took off the store's credit, the tax given back included (D-220). */
  refundsCents: number;
  /** Sales and their tax, less the fee and the refunds: what the week left the store. */
  earnedCents: number;
}

/** getVendorEarnings' answer; undefined when any amount is not whole cents. */
export function readEarnings(answer: unknown): Earnings | undefined {
  if (typeof answer !== "object" || answer === null) return undefined;
  const { salesCents, taxCollectedCents, commissionCents, refundsCents } = answer as Record<
    string,
    unknown
  >;
  const amounts = [salesCents, taxCollectedCents, commissionCents, refundsCents];
  if (!amounts.every((c) => Number.isSafeInteger(c))) return undefined;
  const [sales, tax, fee, refunds] = amounts as [number, number, number, number];
  return {
    salesCents: sales,
    taxCents: tax,
    feeCents: fee,
    refundsCents: refunds,
    earnedCents: sales + tax - fee - refunds,
  };
}

/** Orders the store still has to accept or decline. */
export const newOrders = (orders: readonly VendorOrder[]): number =>
  orders.filter((o) => tabOf(o.status) === "new").length;

const RANK = { new: 0, progress: 1, ready: 2, done: 3 } as const;
const HOME_ROWS = 6;

/**
 * Home's list: new orders first, then what is being prepared or waiting (whatever day it came),
 * then today's orders that are finished, in the order the page already sorts them; six at most.
 */
export function homeOrders(
  orders: readonly VendorOrder[],
  now: number,
  timezone: string,
): VendorOrder[] {
  const today = localAt(timezone, now).date;
  return orders
    .flatMap((order) => {
      const tab = tabOf(order.status);
      if (tab === undefined) return [];
      if (tab === "done" && localAt(timezone, Date.parse(order.createdAt)).date !== today) {
        return [];
      }
      return [{ order, rank: RANK[tab] }];
    })
    .sort((a, b) => a.rank - b.rank)
    .slice(0, HOME_ROWS)
    .map(({ order }) => order);
}
