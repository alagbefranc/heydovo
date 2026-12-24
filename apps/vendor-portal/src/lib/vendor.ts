/**
 * The part of vendor-service `getVendor`'s answer (packages/contracts VendorProfile) the landing
 * page shows. Read field by field, so the page never pulls zod into the browser; an answer it
 * cannot read is "try again", never a blank store.
 */

const STATUSES = ["applied", "under_review", "approved", "paused", "rejected", "closed"] as const;
export type VendorStatus = (typeof STATUSES)[number];

/** One opening range of a weekday (0 = Sunday), local "HH:MM" times. */
export interface Hours {
  weekday: number;
  opens: string;
  closes: string;
}

/** The store's first location, as Home needs it: whether it is open now, and what a pause names. */
export interface Place {
  id: string;
  timezone: string;
  hours: Hours[];
  closures: { startsAt: string; endsAt: string }[];
}

export interface StoreSummary {
  name: string;
  status: VendorStatus;
  kind: "product" | "service";
  /** The first location's city, when it has one. */
  city: string | undefined;
  /** The first location's own pause (new orders off), set by the store. */
  paused: boolean;
  /** The first location has opening hours (Get started's "Where and when", D-180). */
  hasHours: boolean;
  /** The store's categories: which portal it gets (src/lib/setup.ts portalOf). */
  categories: string[];
  /** When the store applied (Home's review timeline). */
  since: string | undefined;
  /** How many locations it has: Home pauses the store only when there is one. */
  places: number;
  place: Place | undefined;
  /** The person signed in owns the store: what the menu offers, never what they may read. */
  isOwner: boolean;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/;
export const isoOf = (v: unknown): string | undefined =>
  typeof v === "string" && !Number.isNaN(Date.parse(v)) ? v : undefined;

/** A zone this browser can compute in; without one, nothing is said about the hours. */
export function isTimezone(v: unknown): v is string {
  if (typeof v !== "string") return false;
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone: v });
    return true;
  } catch {
    return false;
  }
}

const rows = (v: unknown): Record<string, unknown>[] =>
  Array.isArray(v) ? (v as unknown[]).filter(isRecord) : [];

function readPlace(location: unknown): Place | undefined {
  if (!isRecord(location)) return undefined;
  const { locationId, timezone } = location;
  if (typeof locationId !== "string" || locationId === "" || !isTimezone(timezone)) {
    return undefined;
  }
  return {
    id: locationId,
    timezone,
    hours: rows(location["hours"]).flatMap(({ weekday, opens, closes }) =>
      Number.isInteger(weekday) &&
      (weekday as number) >= 0 &&
      (weekday as number) <= 6 &&
      typeof opens === "string" &&
      typeof closes === "string" &&
      CLOCK.test(opens) &&
      CLOCK.test(closes)
        ? [{ weekday: weekday as number, opens, closes }]
        : [],
    ),
    closures: rows(location["closures"]).flatMap((c) => {
      const startsAt = isoOf(c["startsAt"]);
      const endsAt = isoOf(c["endsAt"]);
      return startsAt === undefined || endsAt === undefined ? [] : [{ startsAt, endsAt }];
    }),
  };
}

/** getVendor's answer; `isOwner` is the Worker's word (src/lib/client.ts), not in the answer. */
export function readVendor(answer: unknown, isOwner = false): StoreSummary | undefined {
  if (!isRecord(answer)) return undefined;
  const { displayName, status, kind, locations, categories } = answer;
  if (typeof displayName !== "string" || displayName === "") return undefined;
  if (!STATUSES.includes(status as VendorStatus)) return undefined;
  if (kind !== "product" && kind !== "service") return undefined;
  const first = Array.isArray(locations) ? (locations as unknown[])[0] : undefined;
  const address = isRecord(first) ? first["address"] : undefined;
  const city =
    isRecord(address) && typeof address["city"] === "string" ? address["city"] : undefined;
  return {
    name: displayName,
    status: status as VendorStatus,
    kind,
    city,
    paused: isRecord(first) && first["paused"] === true,
    hasHours: isRecord(first) && Array.isArray(first["hours"]) && first["hours"].length > 0,
    categories: Array.isArray(categories)
      ? categories.filter((c): c is string => typeof c === "string")
      : [],
    since: isoOf(answer["createdAt"]),
    places: Array.isArray(locations) ? locations.length : 0,
    place: readPlace(first),
    isOwner,
  };
}
