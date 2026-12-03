import type { VendorStatus } from "@heydovo/contracts";

/**
 * The vendor status cache's ordering rule (D-083 item 1, D-084 item 5 and readings): the pure
 * function the queue consumer (step 9, `vendor.applied` and `vendor.status_changed`) applies to
 * `authsec.vendor_status_cache`. Not wired to a queue yet.
 *
 * - An event changes the cache only when it is newer (`occurredAt`) than what the cache holds, so a
 *   late event never overwrites a later status (a late `approved` never overwrites a pause or a
 *   closing that happened after it).
 * - An event with the same `occurredAt` never moves a status back from a held status (see
 *   `HELD_STATUSES`) to a less restrictive one; between two other statuses, the more restrictive
 *   wins, so a tie always fails toward less access.
 * - The same event again (same `eventId`) changes nothing.
 * - An event dated more than 5 minutes in the future (`MAX_FUTURE_MS`) is ignored, so one
 *   future-dated event cannot pin a status against every later one.
 * - An unknown vendor gets the event's status, whatever it is; a vendor never heard of is never
 *   defaulted to any status (src/sessions.ts refuses it as UNAVAILABLE).
 *
 * D-084 names `suspended`, which the contract's `VendorStatus` does not have (applied,
 * under_review, approved, paused, rejected, closed): read here as the statuses that stop a vendor,
 * `paused`, `rejected` and `closed` [CONFIRM the exact order rule at step 9 with vendor-service's
 * events, D-084 readings].
 */

export interface VendorStatusRow {
  vendorId: string;
  status: VendorStatus;
  statusAt: Date;
  eventId: string;
}

export interface VendorStatusEvent {
  eventId: string;
  occurredAt: Date;
  vendorId: string;
  status: VendorStatus;
}

/** The statuses an equal-time event never moves back from (D-084's "suspended or closed"). */
export const HELD_STATUSES: ReadonlySet<VendorStatus> = new Set(["paused", "rejected", "closed"]);

/** Higher is more restrictive: a tie goes to the higher rank. */
const RESTRICTION: Record<VendorStatus, number> = {
  approved: 0,
  applied: 1,
  under_review: 2,
  paused: 3,
  rejected: 4,
  closed: 5,
};

/** How far in the future an event's `occurredAt` may be (clock skew between Workers). */
export const MAX_FUTURE_MS = 5 * 60_000;

/** The row the cache should hold after `event`, or undefined when the event changes nothing. */
export function applyVendorStatusEvent(
  current: VendorStatusRow | undefined,
  event: VendorStatusEvent,
  now: number,
): VendorStatusRow | undefined {
  if (Number.isNaN(event.occurredAt.getTime())) return undefined;
  if (event.occurredAt.getTime() > now + MAX_FUTURE_MS) return undefined;
  const next: VendorStatusRow = {
    vendorId: event.vendorId,
    status: event.status,
    statusAt: event.occurredAt,
    eventId: event.eventId,
  };
  if (current === undefined) return next;
  if (current.vendorId !== event.vendorId) return undefined;
  if (current.eventId === event.eventId) return undefined;
  const currentAt = current.statusAt.getTime();
  const eventAt = event.occurredAt.getTime();
  if (eventAt > currentAt) return next;
  if (eventAt < currentAt) return undefined;
  // The same instant: never back from a held status, and otherwise the more restrictive wins.
  if (HELD_STATUSES.has(current.status) && !HELD_STATUSES.has(event.status)) return undefined;
  if (RESTRICTION[event.status] <= RESTRICTION[current.status]) return undefined;
  return next;
}
