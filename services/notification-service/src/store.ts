import type { Envelope } from "@heydovo/contracts";

/**
 * What the handlers need from the database, one transaction at a time (src/db.ts is the Postgres
 * implementation; test/memory-store.ts the in-memory one). Plain reads and writes only: the rules
 * live in the callers, so the two implementations cannot disagree on a rule.
 *
 * Nothing here holds an address, a phone number, a code or a link (§22: this service keeps no
 * address; D-094 item 1): the log names the person by id and the message by template key.
 */

/** This service acts only as itself (RLS `system`): it has no web door and acts for nobody. */
export interface Actor {
  kind: "system";
}

export type Channel = "text" | "email" | "push";
export type LogStatus = "sending" | "sent" | "queued";
export type RecipientType = "user" | "vendor_staff";
export type TombstoneKind = "order" | "user";

export interface LogRow {
  id: string;
  recipientType: RecipientType;
  recipientId: string;
  channel: Channel;
  templateKey: string;
  status: LogStatus;
  /** Email Service's message id, or the message.send event id: never an address or a number. */
  providerId?: string | undefined;
  /** A direct send's key (the emailed code, the confirm link): one send per key. */
  idempotencyKey?: string | undefined;
  /** SHA-256 of the request's non-secret fields, so the same key with another request is refused. */
  requestHash?: string | undefined;
  createdAt: Date;
}

/** A new-order alert waiting for its reminder at half the accept time (§17). */
export interface AlertRow {
  orderId: string;
  ref: string;
  locationId: string;
  /** The event that raised it: the reminder's step keys derive from it. */
  eventId: string;
  acceptDeadline: Date;
  remindAt: Date;
  remindedAt?: Date | undefined;
  /** Accepted, declined or cancelled: no reminder any more. */
  settledAt?: Date | undefined;
}

export interface Tx {
  /** Serialises work under one key (an advisory lock for the transaction). */
  lockKey(key: string): Promise<void>;
  logByKey(idempotencyKey: string): Promise<LogRow | undefined>;
  insertLog(row: LogRow): Promise<void>;
  markSent(idempotencyKey: string, providerId: string): Promise<void>;
  /** Removes a direct send's claim when the send failed, so a retry may send. */
  dropClaim(idempotencyKey: string): Promise<void>;

  writeEvent(envelope: Envelope): Promise<void>;
  /** True the first time this event id is seen (packages/sdk processOnce). */
  recordEvent(eventId: string): Promise<boolean>;
  /** Forgets processed event ids older than `olderThanMs` (the sdk's prune); returns how many. */
  pruneProcessed(olderThanMs: number): Promise<number>;

  insertAlert(row: AlertRow): Promise<void>;
  /** Marks an order's alert settled; a no-op when there is none. */
  settleAlert(orderId: string, at: Date): Promise<void>;
  /** Unsettled, unreminded alerts due by `now` whose accept deadline has not passed (50 at most). */
  dueAlerts(now: Date): Promise<AlertRow[]>;
  markReminded(orderId: string, at: Date): Promise<void>;

  /** The latest marketing (CASL) consent recorded for a person; undefined when none. */
  marketingConsent(userId: string): Promise<boolean | undefined>;
  /** Keeps the newest choice only (by the consent's time). */
  saveMarketingConsent(userId: string, granted: boolean, at: Date): Promise<void>;

  /**
   * Remembers that an order was settled or a person erased, so an event delivered late (a retried
   * `order.confirmed`, a `consent.changed` after `user.closed`) cannot undo it. Kept 12 months.
   */
  addTombstone(kind: TombstoneKind, id: string, at: Date): Promise<void>;
  hasTombstone(kind: TombstoneKind, id: string): Promise<boolean>;
  /** An alert was already raised for this order, or the order is settled. */
  orderKnown(orderId: string): Promise<boolean>;

  /** §22: the person's log entries and consent copy. */
  eraseUser(userId: string): Promise<void>;
  /** Retention: log entries, past alerts and tombstones older than `before`. */
  purge(before: Date): Promise<number>;
}

export interface Store {
  tx<T>(actor: Actor, work: (tx: Tx) => Promise<T>, access?: "read" | "write"): Promise<T>;
}

export const SYSTEM: Actor = { kind: "system" };
