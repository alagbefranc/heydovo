import type {
  Address,
  CaptureSplits,
  Envelope,
  OrderStatus,
  PaymentPlan,
  RefundReasonKind,
  Totals,
} from "@heydovo/contracts";
import type { z } from "zod";

/**
 * What the methods need from the database, one transaction at a time (test/memory-store.ts is the
 * in-memory implementation for the logic tests, src/db.ts the Postgres one the Worker runs). The
 * rules live in the callers; these are plain reads and writes. `order(id, true)` locks the row
 * (`for update`), which is how the first of two simultaneous actions wins (§17).
 */

/** RLS actor (docs/RLS_POLICIES.md): the customer, a vendor, staff, or the service's own work. */
export type Actor =
  | { kind: "user"; userId: string }
  | { kind: "vendor"; vendorId: string; vendorStatus: string; vendorRole: string }
  | { kind: "staff"; staffRole: string }
  | { kind: "system" };

export interface LineRow {
  id: string;
  productId: string;
  name: string;
  qty: number;
  unitPriceCents: number;
  taxCategory: string;
  /** This line's item tax, rounded on its own (§3). */
  taxCents: number;
  status: "ok" | "substituted" | "refunded";
  /** A substitute the vendor offered and the customer has not answered yet. */
  proposedSubstituteId?: string | undefined;
}

/**
 * A money step the wallet still has to take, recorded in the transaction that decided it and taken
 * after commit (src/settle.ts); one that fails stays undone and the sweep tries it again with the
 * same idempotency key, so it is taken once.
 */
export type Settlement = {
  key: string;
  done?: boolean;
  /**
   * Refused for good by the other service: never asked again. Not `done` until staff are told
   * (src/alerts.ts); done and refused is one they were told of, or one refused before they were.
   */
  refused?: boolean;
  /** When its own first try could not take it (ISO): a step behind another has none (src/retry.ts). */
  since?: string;
  /** The last try that could not take it, once the quick ones are over (ISO). */
  triedAt?: string;
  /** Counted in a staff alert as stuck: never told as stuck again. */
  told?: boolean;
} & (
  | { kind: "release"; holdId: string; amountCents?: number | undefined }
  | {
      kind: "capture";
      /**
       * Absent for a pay-by-link payment whose hold wallet has not reported yet (`hold.created`):
       * taken from the order (`holdId`, or the extra's `extraHoldId` for `delivery_extra`) when
       * known, and waited for until then.
       */
      holdId?: string | undefined;
      part?: "order" | "delivery_extra" | "final_extra" | undefined;
      splits: z.input<typeof CaptureSplits>;
    }
  | {
      kind: "refund";
      amountCents: number;
      reasonKind: z.infer<typeof RefundReasonKind>;
      reason: string;
      /**
       * What the refund is for (D-223), decided and saved with the step, sent as saved and never
       * worked out later: a step without them was made before, and goes out as it was. The item is
       * an order line; the part is the payment given back. Neither: the whole order or booking.
       */
      itemId?: string | undefined;
      part?: "delivery_extra" | undefined;
      approvalIds?: string[] | undefined;
    }
  /** `reasonKind` is saved with the step; without one it was, and is, sent as `over_cap_cancel`. */
  | { kind: "compensate"; amountCents: number; reasonKind?: "no_courier" }
  /**
   * The order's courier, cancelled with it: the one it knows (`deliveryId`), or the one a booking
   * whose answer never came may have booked, found by its quote (`quoteId`; D-239).
   */
  | { kind: "cancel_delivery"; deliveryId: string; quoteId?: undefined }
  | { kind: "cancel_delivery"; quoteId: string; deliveryId?: undefined }
  /**
   * A booking's payment, arrived and not yet confirmed onto its slot (D-173): done once the slot
   * check has booked it or given the money back. Never a wallet step: the sweep runs the check.
   * `alertedHour`: the last hour bucket (whole hours since 15 minutes after `paidAt`) in which ops
   * were told it is still unconfirmed (src/bookings.ts `unconfirmedAlert`; review F4).
   */
  | { kind: "slot_check"; amountCents: number; paidAt: string; alertedHour?: number | undefined }
  /**
   * A booking's final-price links used up at auth-security (`consumeSecureLinks`, D-169 M2) once the
   * price is answered or its wait ends; its key is `consume:<bookingId>:<revision>` (D-172 item 7).
   * Never a wallet step.
   */
  | { kind: "consume" }
  /**
   * An order's courier not had yet (src/courier.ts `courierTried`): how often Uber refused it, when
   * the sweep asks again, whether the last booking's answer was lost, and since when (`since`);
   * `told`: staff know. `offer`: the customer was offered pickup or a refund (src/no-courier.ts), to
   * answer by then. Gone once the order leaves
   * READY (src/deps.ts `transition`). Never a wallet step: always `done`.
   */
  | {
      kind: "courier_tries";
      refusals: number;
      nextAt: string;
      lost?: boolean;
      offer?: { replyBy: string };
    }
);

/**
 * A booking's final price (D-166 items 2 to 5, 21; migration 0039's `final_*` columns): the whole
 * job before tax, its tax and total as shown and hashed, how far the total passes what was approved,
 * and when its wait ends (24 hours or D-165's hold deadline, whichever first; after a decline, the
 * wait for the one revision).
 */
export interface FinalQuote {
  amountCents: number;
  summaryHash: string;
  state: "pending" | "approved" | "declined";
  revision: 1 | 2;
  extraCents: number;
  taxCents: number;
  totalCents: number;
  expiresAt: Date;
  notes?: string | undefined;
  remindedAt?: Date | undefined;
  /** The wallet's `final_extra` hold, once the difference is paid (`hold.created`). */
  holdId?: string | undefined;
  /** The prices the customer declined (0039's `final_declines` check). */
  declines: number;
}

/** The open over-cap question (D-022, D-037): only the part above the cap is asked. */
export interface OverCap {
  quoteId: string;
  quoteCents: number;
  extraCents: number;
  extraSummaryHash: string;
  extraPlan: z.infer<typeof PaymentPlan>;
  replyBy: Date;
  /** Set when the customer said YES to the extra: by when it must be paid. */
  payBy?: Date | undefined;
  /** The extra's hold: a card hold (pin.verified), or a link payment's (hold.created). */
  extraHoldId?: string | undefined;
  extraPaid?: boolean | undefined;
  /** Paid through the extra's payment link (so it is refunded, not released, if given back). */
  extraByLink?: boolean | undefined;
  /** Paid, then given back while the order goes on (no courier: collected), `extraPaid` false. */
  extraBack?: boolean | undefined;
  /** Closed without the extra being paid (absorbed, switched to pickup, cancelled). */
  closed?: boolean | undefined;
}

export interface OrderRow {
  id: string;
  ref: string;
  userId: string;
  vendorId: string;
  vendorName: string;
  locationId: string;
  fulfilment: "delivery" | "pickup";
  status: z.infer<typeof OrderStatus>;
  lines: LineRow[];
  totals: z.infer<typeof Totals>;
  deliveryFeeTaxCents: number;
  commissionBps: number;
  /** The tax rates' province (the store's). */
  province: string;
  summaryHash: string;
  summaryShownAt: Date;
  paymentPlan: z.infer<typeof PaymentPlan>;
  /** A PIN plan's card, the Vault's default when priced (D-134, D-156; its id in the summary's hash). */
  savedCard?: { cardId: string; brand: string; last4: string } | undefined;
  /** The Dovo Points the PIN approved (D-089 item 5), from `pin.verified`; 0 until then. */
  pointsUsed: number;
  addressId?: string | undefined;
  /** Snapshots for the courier, erased after the dispute and chargeback windows (§22). */
  dropoff?: Address | undefined;
  pickupAddress: Address;
  quoteId?: string | undefined;
  quoteFeeCents?: number | undefined;
  quoteExpiresAt?: Date | undefined;
  etaAt?: Date | undefined;
  paymentExpiresAt?: Date | undefined;
  /** The card hold (PIN), or the link payment's hold in `user_hold` (from `hold.created`, §6). */
  holdId?: string | undefined;
  paidByLink: boolean;
  acceptDeadline?: Date | undefined;
  readyAt?: Date | undefined;
  deliveryId?: string | undefined;
  deliveryBookedFeeCents?: number | undefined;
  deliveryProvider?: string | undefined;
  trackingUrl?: string | undefined;
  /** The courier still has to be booked (set at ready, cleared once booked or decided). */
  courierPending: boolean;
  /** The quote a booking was asked for: a retry books it again under the same key (rule 9). */
  bookingQuoteId?: string | undefined;
  overCap?: OverCap | undefined;
  pickupCodeHash?: string | undefined;
  pickupCodeTries: number;
  settlements: Settlement[];
  /** Set by `user.closed`: the snapshots go once this has passed and the order is closed (§22). */
  eraseAfter?: Date | undefined;
  /** createDraft's key: unique, so two racing retries cannot make two drafts (rule 9). */
  idempotencyKey: string;
  correlationId: string;
  createdAt: Date;
  updatedAt: Date;
}

/** A trades booking as drafted (D-138 item 2; orders.bookings, migration 0033). */
export interface BookingRow {
  id: string;
  ref: string;
  userId: string;
  vendorId: string;
  vendorName: string;
  serviceId: string;
  serviceName: string;
  slotStart: Date;
  slotEnd: Date;
  emergency: boolean;
  addressId: string;
  /** Absent once erased (§22). */
  address?: Address | undefined;
  notes?: string | undefined;
  photoKeys: string[];
  status: string;
  calloutFeeCents: number;
  totals: OrderRow["totals"];
  commissionBps: number;
  province: string;
  summaryHash: string;
  summaryShownAt: Date;
  paymentPlan: OrderRow["paymentPlan"];
  /** When the PIN or payment link of AWAITING_PAYMENT ends. */
  paymentExpiresAt?: Date | undefined;
  /** The wallet's hold once paid. */
  holdId?: string | undefined;
  /** vendor-service's slot this booking held at its YES (`holdSlot`; migration 0039). */
  slotId?: string | undefined;
  /** Wallet steps decided with a change and taken after it, as an order's (src/settle.ts). */
  settlements: Settlement[];
  /** The pro's final price, once sent (order-booking C); never cleared. */
  finalQuote?: FinalQuote | undefined;
  /** Set by `user.closed`: the snapshot goes once this has passed and the booking is closed (§22). */
  eraseAfter?: Date | undefined;
  idempotencyKey: string;
  correlationId: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface StatusEventRow {
  refType: "order" | "booking";
  refId: string;
  from: string | null;
  to: string;
  actorKind: "user" | "vendor" | "staff" | "system";
  staffId?: string | undefined;
  via?: string | undefined;
  reason?: string | undefined;
  at: Date;
}

export interface KeyedRow {
  requestHash: string;
  response: unknown;
  createdAt: Date;
}

export interface VendorFilter {
  vendorId: string;
  locationIds?: readonly string[] | undefined;
  statuses?: readonly string[] | undefined;
  from?: Date | undefined;
  to?: Date | undefined;
  /** The previous page's last id (newest first). */
  after?: string | undefined;
  limit: number;
}

export interface Tx {
  order(id: string, lock?: boolean): Promise<OrderRow | undefined>;
  orderByRef(ref: string): Promise<OrderRow | undefined>;
  /**
   * Inserts a new order and its lines; false (and nothing written) when another order holds its
   * ref, which the caller may not see under RLS; IDEMPOTENCY_KEY_REUSED for a key or id taken.
   */
  insertOrder(row: OrderRow): Promise<boolean>;
  /** Writes every mutable field back, as given (it never sets `updatedAt` itself). */
  saveOrder(row: OrderRow): Promise<void>;
  /** Newest first. */
  vendorOrders(filter: VendorFilter): Promise<OrderRow[]>;
  /** Orders the sweep may have work on (open, or a settlement not done), by id, after `after`. */
  openOrders(limit: number, after?: string): Promise<OrderRow[]>;

  /** Every order of one user (erasure, §22). */
  userOrders(userId: string): Promise<OrderRow[]>;
  /** Every booking of one user (erasure, §22). */
  userBookings(userId: string): Promise<BookingRow[]>;
  /** Bookings whose `eraseAfter` is at or before `at` and that still hold a snapshot. */
  bookingsToErase(at: Date, limit: number): Promise<BookingRow[]>;
  /** Orders whose `eraseAfter` is at or before `at` and that still hold a drop-off snapshot. */
  ordersToErase(at: Date, limit: number): Promise<OrderRow[]>;

  /** False when the ref is taken (the caller draws another); a key or id taken is IDEMPOTENCY_KEY_REUSED. */
  insertBooking(row: BookingRow): Promise<boolean>;
  booking(id: string, lock?: boolean): Promise<BookingRow | undefined>;
  bookingByRef(ref: string): Promise<BookingRow | undefined>;
  /**
   * Writes status, summaryShownAt, paymentExpiresAt, holdId, slotId, settlements, eraseAfter, the
   * snapshot (address, notes, photo keys: cleared by erasure) and updatedAt back.
   */
  saveBooking(row: BookingRow): Promise<void>;
  /** Bookings the sweep has work on (open, or a wallet step not taken), by id, after `after`. */
  openBookings(limit: number, after?: string): Promise<BookingRow[]>;
  addStatusEvent(row: StatusEventRow): Promise<void>;
  /** Oldest first. */
  statusEvents(refType: "order" | "booking", refId: string): Promise<StatusEventRow[]>;

  lockKey(method: string, key: string): Promise<void>;
  keyed(method: string, key: string): Promise<KeyedRow | undefined>;
  putKeyed(method: string, key: string, row: KeyedRow): Promise<void>;
  /** Deletes keyed answers created before `before`, at most `limit`; returns how many. */
  deleteKeyedBefore(before: Date, limit: number): Promise<number>;
  /**
   * D-164: deletes the confirm methods' answers stored with a PIN or pay link (`pinLinkUrl`,
   * `payLinkUrl`; only answers written before D-164 have one), created before `before`, at most
   * `limit`, oldest first; returns how many.
   */
  deleteLinkAnswersBefore(before: Date, limit: number): Promise<number>;
  /**
   * D-164 (amended): takes a mint lease, a row of the key table under a `mintLease` method (its
   * request hash the holder's hash, its answer `{until}`), on the store's own clock (the
   * database's): a lease of that key whose `until` has passed (a crashed holder's) is deleted
   * first; then this one is written, ending `leaseMs` from now, unless another holder's is there.
   * True when taken. The caller holds the key's lock (`lockKey`).
   */
  takeLease(method: string, key: string, holderHash: string, leaseMs: number): Promise<boolean>;
  /** Deletes the lease only while `holderHash` holds it; true when it did (it was still ours). */
  releaseLease(method: string, key: string, holderHash: string): Promise<boolean>;

  writeEvent(envelope: Envelope): Promise<void>;
  /** Whether this event id was handled already. */
  isRecorded(eventId: string): Promise<boolean>;
  /** Records a handled event id; true the first time (packages/sdk processOnce). */
  recordEvent(eventId: string): Promise<boolean>;
}

export interface Store {
  tx<T>(actor: Actor, work: (tx: Tx) => Promise<T>, access?: "read" | "write"): Promise<T>;
}
