/**
 * The part of vendor-service `getVendor`'s answer (packages/contracts VendorProfile) the landing
 * page shows. Read field by field, so the page never pulls zod into the browser; an answer it
 * cannot read is "try again", never a blank store.
 */

const STATUSES = ["applied", "under_review", "approved", "paused", "rejected", "closed"] as const;
export type VendorStatus = (typeof STATUSES)[number];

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
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

export function readVendor(answer: unknown): StoreSummary | undefined {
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
  };
}
