import { EVENTS, vendorServiceEvents } from "@heydovo/contracts";
import type { EventDef, VendorStaffRole, VendorStatus } from "@heydovo/contracts";
import { parseEvent } from "@heydovo/sdk";

import type { Logger } from "./lib/logger";
import { refuse } from "./refuse";
import { applyVendorStatusEvent, MAX_FUTURE_MS } from "./vendor-status";
import type { VendorStatusRow } from "./vendor-status";
import type { VendorTx } from "./vendor-store";

/**
 * The inbox consumer for vendor-service's events (D-197; D-084 items 2 and 5):
 * - `vendor.applied`, `vendor.status_changed` and `vendor.updated` (each carries the vendor's status
 *   at its time) fill `vendor_status_cache` by the ordering rule of src/vendor-status.ts (a late
 *   event never overwrites a newer status).
 * - `vendor.updated` with `staff` fills `vendor_staff_index`: an active member's row (its role at
 *   that one vendor, from vendor-service) is written only when the event is newer than the row
 *   (`synced_at` = the event's `occurredAt`), an inactive one's removed; each listed member's open
 *   action links and records are voided (§17). The locations are never taken from an event.
 * - A vendor whose cached status is `rejected` or `closed` keeps no index rows: they are removed
 *   when that status arrives, and a staff event for it, early or late, writes none.
 * Each event is applied once (its id in `authsec.processed_events`, in the transaction of its
 * change), under a per-vendor lock, so a replay changes nothing and two events of one vendor take
 * turns. The store comes only from the event; a membership also needs the person's
 * `app_metadata` (written by vendor-service with the server-side key), so an event alone grants
 * nothing (docs/THREAT_MODEL.md).
 */

export const CONSUMED = {
  "vendor.applied": vendorServiceEvents["vendor.applied"],
  "vendor.status_changed": vendorServiceEvents["vendor.status_changed"],
  "vendor.updated": vendorServiceEvents["vendor.updated"],
} as const;

const CONSUMER = "auth-security-service";

/** What the consumer needs beyond the vendor-action transaction (src/db.ts `postgresVendorSync`). */
export interface VendorSyncTx extends Pick<VendorTx, "lockSubject" | "voidStaffActions"> {
  /** False when this event id was recorded before (a replay). */
  recordEvent(eventId: string): Promise<boolean>;
  vendorStatusRow(vendorId: string): Promise<VendorStatusRow | undefined>;
  saveVendorStatus(row: VendorStatusRow): Promise<void>;
  /** Writes the member's row unless the row is as new or newer (`synced_at`). */
  syncVendorStaff(member: {
    authUserId: string;
    vendorId: string;
    staffId: string;
    role: VendorStaffRole;
    at: Date;
  }): Promise<void>;
  /** Removes the member's row unless it is newer than `at`. */
  dropVendorStaff(vendorId: string, staffId: string, at: Date): Promise<void>;
  /** Removes every index row of the vendor. */
  clearVendorStaff(vendorId: string): Promise<void>;
}

export interface VendorSyncStore {
  transaction<T>(work: (tx: VendorSyncTx) => Promise<T>): Promise<T>;
}

interface StaffChange {
  staffId: string;
  authUserId: string;
  role: VendorStaffRole;
  active: boolean;
}

const ENDED: ReadonlySet<VendorStatus> = new Set(["rejected", "closed"]);

export async function handleVendorEvent(
  store: VendorSyncStore,
  now: () => number,
  body: unknown,
): Promise<"processed" | "duplicate"> {
  const type = (body as { type?: unknown } | null)?.type;
  if (typeof type !== "string" || !Object.hasOwn(CONSUMED, type)) throw refuse("VALIDATION_FAILED");
  const parsed = parseEvent(CONSUMED[type as keyof typeof CONSUMED] as EventDef, body);
  if (!parsed.ok) throw refuse("VALIDATION_FAILED");
  const event = parsed.event as {
    id: string;
    type: keyof typeof CONSUMED;
    occurredAt: string;
    data: {
      vendorId: string;
      status: VendorStatus;
      changedFields?: string[];
      staff?: StaffChange[];
    };
  };
  const vendorId = event.data.vendorId.toLowerCase();
  const at = new Date(event.occurredAt);
  return store.transaction(async (tx) => {
    await tx.lockSubject(`authsec.vendor:${vendorId}`);
    if (!(await tx.recordEvent(event.id))) return "duplicate";
    // `vendor.applied` and `vendor.status_changed` set the cache by the ordering rule. A
    // `vendor.updated` only seeds a missing row (an index row never exists without a status): its
    // status may have been read before a status change committed, so it never overwrites one.
    // `rejected` and `closed` are final at vendor-service (a new application is a new vendor), so
    // the cache never leaves them either, whatever a later event says.
    let status = await tx.vendorStatusRow(vendorId);
    const next =
      status !== undefined && (ENDED.has(status.status) || event.type === "vendor.updated")
        ? undefined
        : applyVendorStatusEvent(
            status,
            { eventId: event.id, occurredAt: at, vendorId, status: event.data.status },
            now(),
          );
    if (next !== undefined) {
      await tx.saveVendorStatus(next);
      status = next;
    }
    if (status !== undefined && ENDED.has(status.status)) {
      await tx.clearVendorStaff(vendorId);
      return "processed";
    }
    // A staff event dated far ahead would pin its rows against every later one: never applied.
    const staff = event.data.changedFields?.includes("staff") ? (event.data.staff ?? []) : [];
    if (staff.length === 0 || at.getTime() > now() + MAX_FUTURE_MS) return "processed";
    for (const member of staff) {
      const staffId = member.staffId.toLowerCase();
      if (member.active) {
        await tx.syncVendorStaff({
          authUserId: member.authUserId.toLowerCase(),
          vendorId,
          staffId,
          role: member.role,
          at,
        });
      } else {
        await tx.dropVendorStaff(vendorId, staffId, at);
      }
      // Any change for a member voids what was texted to them (§17), as `voidOnEvent` does.
      await tx.voidStaffActions(vendorId, staffId);
    }
    return "processed";
  });
}

/**
 * A contract event that names this service as a consumer but that it does not act on yet
 * (`order.*`, `booking.*`, `user.closed`, …): acked and dropped, so it never fills the dead-letter
 * queue and hides a real failure there (the house pattern, user-service's `notActedOn`).
 */
export function notActedOn(body: unknown): string | undefined {
  const type = (body as { type?: unknown } | null)?.type;
  if (typeof type !== "string" || Object.hasOwn(CONSUMED, type) || !Object.hasOwn(EVENTS, type)) {
    return undefined;
  }
  const def = EVENTS[type as keyof typeof EVENTS];
  return (def.consumers as readonly string[]).includes(CONSUMER) ? type : undefined;
}

interface QueueMessage {
  readonly body: unknown;
  readonly attempts: number;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
}

/** vendor-service's private lane to this service (private-lanes.json "vendor"; D-197 item 5). */
export const VENDOR_LANE_SUFFIX = "-from-vendor";

/**
 * One batch from the inbox or vendor-service's lane (src/index.ts `queue`). vendor-service's
 * events are applied only from its lane, which only vendor-service can send to (the binding
 * allow-list): the same type on the shared inbox, which other services can send to, is acked and
 * dropped with a warning, never applied. The lane carries nothing else: anything other than those
 * events is retried there, then dead-lettered. On the inbox, a contract event not acted on yet is
 * acked; anything else (a type not sent here, a broken event, a failure) is retried after 30 s,
 * then dead-lettered (wrangler.jsonc). Logs carry a contract type name only, never a body.
 */
export async function consumeVendorEvents(
  queue: string,
  messages: readonly QueueMessage[],
  handle: (body: unknown) => Promise<unknown>,
  log: Logger,
): Promise<void> {
  const onLane = queue.endsWith(VENDOR_LANE_SUFFIX);
  for (const message of messages) {
    const type = (message.body as { type?: unknown } | null)?.type;
    const ours = typeof type === "string" && Object.hasOwn(CONSUMED, type);
    if (ours && !onLane) {
      log.warn("event_off_lane", { type });
      message.ack();
      continue;
    }
    const ignored = onLane ? undefined : notActedOn(message.body);
    if (ignored !== undefined) {
      log.info("event_not_acted_on", { type: ignored });
      message.ack();
      continue;
    }
    if (!ours) {
      log.warn("event_retried", {
        type: typeof type === "string" && Object.hasOwn(EVENTS, type) ? type : undefined,
        errorType: "NotOnThisQueue",
        attempts: message.attempts,
      });
      message.retry({ delaySeconds: 30 });
      continue;
    }
    try {
      await handle(message.body);
      message.ack();
    } catch (error) {
      const type = (message.body as { type?: unknown } | null)?.type;
      log.warn("event_retried", {
        type: typeof type === "string" && Object.hasOwn(EVENTS, type) ? type : undefined,
        errorType: error instanceof Error ? error.name : typeof error,
        attempts: message.attempts,
      });
      message.retry({ delaySeconds: 30 });
    }
  }
}
