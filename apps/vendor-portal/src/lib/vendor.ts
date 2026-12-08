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
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

export function readVendor(answer: unknown): StoreSummary | undefined {
  if (!isRecord(answer)) return undefined;
  const { displayName, status, kind, locations } = answer;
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
  };
}
