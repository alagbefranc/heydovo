import type { Address, Envelope } from "@heydovo/contracts";

import type { ProviderName, Status } from "./provider";

/**
 * What the logic needs from the database, one transaction at a time (src/db.ts is the Postgres
 * implementation; test/memory-store.ts the in-memory one). Plain reads and writes: the rules live
 * in the callers. Every caller of this service is another service or the provider, so every
 * transaction runs as actor `system` (docs/RLS_POLICIES.md, `delivery.*`).
 */

export interface QuoteRow {
  id: string;
  provider: ProviderName;
  providerQuoteId: string;
  /** Cleared once the quote can no longer be booked and no delivery in flight needs it (§22). */
  pickup?: Address | undefined;
  dropoff?: Address | undefined;
  orderValueCents: number;
  readyAt: Date;
  feeCents: number;
  etaAt: Date;
  expiresAt: Date;
  createdAt: Date;
}

/**
 * `requested`: reserved for the order before the provider is asked (one courier per order);
 * `refused`: the provider said no, so the order may be booked again. Neither is ever shown.
 */
export type RowStatus = Status | "requested" | "refused";

export interface DeliveryRow {
  id: string;
  orderId: string;
  provider: ProviderName;
  quoteId: string;
  bookKey: string;
  status: RowStatus;
  providerDeliveryId?: string | undefined;
  feeCents?: number | undefined;
  etaAt?: Date | undefined;
  trackingUrl?: string | undefined;
  courierFirstName?: string | undefined;
  /** Set when an order's cancel first asks the provider (its outcome may be unknown). */
  cancelRequestedAt?: Date | undefined;
  createdAt: Date;
  /**
   * The last change. Also moved when a call takes a `requested` row up again (`book`), and on
   * staging when the poll asks about the delivery (src/poll.ts): both rely on `touchedAt`.
   */
  updatedAt: Date;
}

/**
 * A new `updatedAt` that whoever read the row before can tell from the one they saw: always later,
 * even within one millisecond or on a clock that is behind. Under the row's lock.
 */
export const touchedAt = (row: Pick<DeliveryRow, "updatedAt">, now: number): Date =>
  new Date(Math.max(now, row.updatedAt.getTime() + 1));

export interface ProviderConfigRow {
  provider: ProviderName;
  enabled: boolean;
  /** Province codes or `PROVINCE:city` (lower case); none: everywhere. */
  regions?: string[] | undefined;
  priority: number;
}

export interface ProviderEventRow {
  provider: ProviderName;
  providerEventId: string;
  deliveryId: string;
  type: string;
  status: string;
  at: Date;
}

export interface KeyedRow {
  requestHash: string;
  response: unknown;
}

export interface Tx {
  providerConfigs(): Promise<ProviderConfigRow[]>;
  insertQuote(row: QuoteRow): Promise<void>;
  quote(id: string): Promise<QuoteRow | undefined>;

  /** `lock`: `for update`. */
  delivery(id: string, lock?: boolean): Promise<DeliveryRow | undefined>;
  /** The order's delivery that is not `refused`. */
  deliveryForOrder(orderId: string): Promise<DeliveryRow | undefined>;
  /** The order's latest `refused` reservation: an event about it is a courier nobody knows. */
  refusedForOrder(orderId: string): Promise<DeliveryRow | undefined>;
  /** The quote's delivery that is not `refused` (a provider quote books once). */
  deliveryForQuote(quoteId: string): Promise<DeliveryRow | undefined>;
  deliveryByProviderId(
    provider: ProviderName,
    providerDeliveryId: string,
  ): Promise<DeliveryRow | undefined>;
  /**
   * Staging's poll (D-151): deliveries not finished (created, assigned, picked up) with the
   * provider's id, booked since `since`, the one changed or asked longest ago first, `limit` at
   * most.
   */
  deliveriesToPoll(since: Date, limit: number): Promise<DeliveryRow[]>;
  insertDelivery(row: DeliveryRow): Promise<void>;
  /** Writes every mutable column back. */
  saveDelivery(row: DeliveryRow): Promise<void>;
  /** True the first time this provider event id is seen. */
  recordProviderEvent(row: ProviderEventRow): Promise<boolean>;

  /** Serialises writes under one key (an advisory lock for the transaction). */
  lockKey(method: string, key: string): Promise<void>;
  keyed(method: string, key: string): Promise<KeyedRow | undefined>;
  putKeyed(method: string, key: string, row: KeyedRow): Promise<void>;

  writeEvent(envelope: Envelope): Promise<void>;
  /** True the first time this event id is seen (packages/sdk processOnce). */
  recordEvent(eventId: string): Promise<boolean>;
  /** Consumer dedupe records older than 30 days go. */
  pruneEvents(): Promise<void>;

  /**
   * Clears the pickup and drop-off snapshots of quotes that expired and have no booking whose
   * outcome is unknown (`requested`, whose retry resends them; once booked, the courier has
   * them): §22's "drop-off snapshots and courier notes" (the notes are part of the snapshot).
   * Returns how many.
   */
  scrubSnapshots(now: Date): Promise<number>;
  /** A closed user to answer for (`user.closed`); once. */
  addErasure(userId: string, closedAt: Date): Promise<void>;
  /** Unanswered erasures whose closing no remaining snapshot predates (100 at most). */
  erasuresDue(): Promise<string[]>;
  markErased(userId: string, at: Date): Promise<void>;
}

export interface Store {
  tx<T>(work: (tx: Tx) => Promise<T>, access?: "read" | "write"): Promise<T>;
}
