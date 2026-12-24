import type { Envelope, RefType } from "@heydovo/contracts";

import type { Line } from "./ledger";

/**
 * What the wallet needs from its database, one transaction at a time (src/db.ts is the Postgres
 * implementation, test/memory-store.ts the in-memory one). Plain reads and writes: the money rules
 * live in the callers, so the two implementations cannot disagree on a rule.
 */

/** RLS actors: the service's own work, or a vendor reading its own figures (D-047). */
export type Actor =
  { kind: "system" } | { kind: "vendor"; vendorId: string; role: string; status: string };

/**
 * What a hold or link pays for: the order (or a booking's call-out), the extra courier cost
 * (D-022), or a booking's final price above what was approved (D-166 item 4; a booking's only, as
 * the contract and migration 0041 say).
 */
export const PARTS = ["order", "delivery_extra", "final_extra"] as const;
export type Part = (typeof PARTS)[number];

export interface HoldRow {
  id: string;
  userId: string;
  refType: RefType;
  refId: string;
  part: Part;
  /**
   * `card`: a PIN-approved hold on a saved card (D-089). `link`: paid at once by a payment link
   * (Checkout, or a trades booking charged at once; the money sits in `user_hold`, released by
   * refund). `link_auth`: a payment link authorised on our page (D-152), captured at fulfilment and
   * voided on release like a card hold.
   */
  kind: "card" | "link" | "link_auth";
  /** The amount first held (approved, or paid by link). */
  heldCents: number;
  /** What may still be charged: the held amount less anything released or refunded before the charge. */
  amountCents: number;
  pointsUsed: number;
  savedCardId?: string | undefined;
  stripePaymentIntentId?: string | undefined;
  status: "held" | "captured" | "released";
  vendorId?: string | undefined;
  capturedCents: number;
  refundedCents: number;
  pointsReturned: number;
  /** Points the order earned at the charge, and how many were taken back since. */
  pointsEarned: number;
  pointsClawedBack: number;
  /** For statements (§13): the vendor's figures from the charge's splits. */
  itemsSubtotalCents: number;
  vendorTaxCents: number;
  commissionCents: number;
  createdAt: Date;
  capturedAt?: Date | undefined;
  /** A link authorisation (`link_auth`): when it lapses at the bank (about 7 days). */
  captureBefore?: Date | undefined;
}

export interface LinkRow {
  id: string;
  /** The hold the payment becomes, decided when the link is made. */
  holdId: string;
  userId: string;
  refType: RefType;
  refId: string;
  part: Part;
  amountCents: number;
  /** A Checkout link (before D-152, or PAY_LINK_MODE=checkout); else `paymentIntentId`. */
  sessionId?: string | undefined;
  /** A link the pay page confirms with Stripe's Payment Element (D-152). */
  paymentIntentId?: string | undefined;
  /** What a payment becomes: `link` (paid at once) or `link_auth` (authorised, D-152). */
  holdKind: "link" | "link_auth";
  /** Declines on this link (card testing: cancelled after LINK_MAX_FAILURES). */
  failedAttempts: number;
  /** The summary bound into our `pay_link` link (D-152); a new summary is a new link. */
  summaryHash?: string | undefined;
  /** Checkout's URL; none for a link on our page (its `pay_link` token is kept nowhere here). */
  url?: string | undefined;
  status: "open" | "paid" | "expired";
  expiresAt: Date;
  createdAt: Date;
}

export interface CardRow {
  id: string;
  userId: string;
  paymentMethodId: string;
  brand: string;
  last4: string;
  expMonth: number;
  expYear: number;
  isDefault: boolean;
  createdAt: Date;
}

export interface RefundRow {
  id: string;
  holdId: string;
  userId: string;
  refType: RefType;
  refId: string;
  itemId?: string | undefined;
  /** The payment given back (D-223); absent: the whole ref. */
  part?: Part | undefined;
  reasonKind: string;
  amountCents: number;
  pointsReturned: number;
  stripeRefundId?: string | undefined;
  createdAt: Date;
}

export type PointsKind = "earn" | "welcome" | "spend" | "return" | "clawback" | "expire" | "cancel";

export interface PointsEntry {
  id: string;
  userId: string;
  kind: PointsKind;
  /** Signed, never 0: earned and returned positive, spent and taken back negative. */
  points: number;
  refType?: RefType | undefined;
  refId?: string | undefined;
  entryKey: string;
  /** When the points count: 7 days after completion for earned points (§6). */
  availableAt: Date;
  createdAt: Date;
}

export interface ProgressRow {
  userId: string;
  carryCents: number;
  completedOrders: number;
  lastCompletedAt?: Date | undefined;
}

export interface ChargebackRow {
  id: string;
  disputeId: string;
  holdId: string;
  userId: string;
  refType: RefType;
  refId: string;
  vendorId?: string | undefined;
  amountCents: number;
  status: "open" | "evidence_submitted" | "won" | "lost";
  evidenceDueAt: Date;
  openedAt: Date;
  closedAt?: Date | undefined;
}

export interface PayoutRow {
  id: string;
  vendorId: string;
  periodFrom: string;
  periodTo: string;
  amountCents: number;
  transferId?: string | undefined;
  status: "pending" | "sent" | "failed";
  createdAt: Date;
  sentAt?: Date | undefined;
  /** When a run last took it to send `amountCents`; absent once Stripe refused that for good. */
  claimedAt?: Date | undefined;
}

export interface LedgerPost {
  id: string;
  kind: string;
  refType?: RefType | undefined;
  refId?: string | undefined;
  /** Unique: per (refType, refId, entryKind, part), so a retry can never post twice (§6). */
  entryKey: string;
  lines: Line[];
  createdAt: Date;
}

export interface LedgerEntryView {
  /** The entry's id: the page cursor (entries in id order). */
  id: string;
  transactionId: string;
  kind: string;
  account: string;
  amountCents: number;
  refType?: RefType | undefined;
  refId?: string | undefined;
  createdAt: Date;
}

export interface LedgerFilter {
  userId?: string | undefined;
  account?: string | undefined;
  refType?: RefType | undefined;
  refId?: string | undefined;
  from?: Date | undefined;
  to?: Date | undefined;
}

export interface KeyedRow {
  requestHash: string;
  response: unknown;
}

export interface Tx {
  hold(id: string, lock?: boolean): Promise<HoldRow | undefined>;
  /** The ref's holds, oldest first (order part first), locked when asked. */
  holdsFor(refType: RefType, refId: string, lock?: boolean): Promise<HoldRow[]>;
  holdByPaymentIntent(paymentIntentId: string): Promise<HoldRow | undefined>;
  openHoldCount(userId: string): Promise<number>;
  /**
   * Authorisations still held whose lapse would lose money (an order's PIN hold, any `link_auth`;
   * never a booking's PIN hold, charged off-session after its lapse, D-089 item 3) that lapse after
   * `after` and at or before `until`, soonest first, at most `limit`. A hold lapses at its
   * `capture_before`, or without one `lifeMs` after it was made (the lapse alert, D-165;
   * src/lapse.ts).
   */
  lapsingHolds(after: Date, until: Date, lifeMs: number, limit: number): Promise<HoldRow[]>;
  insertHold(row: HoldRow): Promise<void>;
  /** Writes every mutable column back. */
  saveHold(row: HoldRow): Promise<void>;

  /** The ref's latest link for the part, any status. */
  linkFor(refType: RefType, refId: string, part: Part): Promise<LinkRow | undefined>;
  linkBySession(sessionId: string): Promise<LinkRow | undefined>;
  linkByPaymentIntent(paymentIntentId: string): Promise<LinkRow | undefined>;
  /** Counts one more decline on the link; returns the new count. */
  /** One more decline on an open link; undefined when the link is no longer open. */
  countLinkFailure(id: string): Promise<number | undefined>;
  /**
   * open → paid or expired, only if still open (waits for and loses to a concurrent change), so
   * a link is paid or closed once, and a PaymentIntent is cancelled at Stripe only after its link
   * closed here (review H1).
   */
  closeLink(id: string, status: "paid" | "expired"): Promise<boolean>;
  /**
   * A customer's PaymentIntent links made by `madeBy` (the freeze), not paid and within their 30
   * minutes (D-152); a link made after the freeze is never touched by its redelivery.
   */
  liveIntentLinks(userId: string, now: Date, madeBy: Date): Promise<LinkRow[]>;
  /**
   * Open PaymentIntent links that expired before `before`, at most `limit`: in id order from just
   * after `from`, then from the lowest id up to `from` (the sweep's start, moved each run, so links
   * it cannot settle never hold back the others).
   */
  expiredIntentLinks(before: Date, from: string, limit: number): Promise<LinkRow[]>;
  insertLink(row: LinkRow): Promise<void>;
  saveLinkStatus(id: string, status: LinkRow["status"]): Promise<void>;

  customer(userId: string): Promise<string | undefined>;
  userByCustomer(customerId: string): Promise<string | undefined>;
  insertCustomer(userId: string, customerId: string): Promise<void>;
  cards(userId: string): Promise<CardRow[]>;
  insertCard(row: CardRow): Promise<void>;
  deleteCard(id: string): Promise<void>;
  setDefaultCard(userId: string, cardId: string): Promise<void>;
  /** Erases the Vault for a closed user (§22): the cards and the customer reference. */
  eraseVault(userId: string): Promise<void>;

  refundsFor(refType: RefType, refId: string): Promise<RefundRow[]>;
  /** Photo refunds (`item_issue`) of the user since `since`: how many and how much. */
  photoRefundsSince(userId: string, since: Date): Promise<{ count: number; cents: number }>;
  insertRefund(row: RefundRow): Promise<void>;

  /** False when the entry key was already posted (nothing written). */
  post(post: LedgerPost): Promise<boolean>;
  /** The lines a transaction posted, by its entry key. */
  linesOf(entryKey: string): Promise<Line[]>;
  ledger(
    filter: LedgerFilter,
    after: string | undefined,
    limit: number,
  ): Promise<LedgerEntryView[]>;
  /** The account's balance (debits positive) from entries created at or before `at`. */
  balance(account: string, at?: Date): Promise<number>;
  /** What refunds posted from `from` to `to` took off the vendor's payable, for every reason (§12). */
  vendorRefundCents(vendorId: string, from: Date, to: Date): Promise<number>;
  /** Vendors with a payable that may be due, ids after `after` ("" for the first), at most `limit`. */
  vendorsWithPayable(after: string, limit: number): Promise<string[]>;
  /**
   * A vendor's payable due for payout (§13): credits up to `cutoff` (orders completed more than the
   * buffer ago) and every debit (payouts, vendor-fault refunds), as a positive amount owed.
   */
  vendorPayableDue(vendorId: string, cutoff: Date): Promise<number>;

  /** False when the key was already used (nothing written). */
  insertPoints(entry: PointsEntry): Promise<boolean>;
  pointsBalance(userId: string, now: Date): Promise<{ available: number; arriving: number }>;
  /**
   * Points still on their way, by the day they arrive (the Vault page, D-156): what takebacks left
   * of each arrival, those with any left, soonest first, at most 50.
   */
  pointsArriving(userId: string, now: Date): Promise<{ points: number; arrivesAt: Date }[]>;
  progress(userId: string, lock?: boolean): Promise<ProgressRow | undefined>;
  saveProgress(row: ProgressRow): Promise<void>;
  /** Users with points whose last completed order was before `before` (expiry, §6). */
  inactiveWithPoints(before: Date, limit: number): Promise<string[]>;

  chargeback(id: string): Promise<ChargebackRow | undefined>;
  chargebackByDispute(disputeId: string): Promise<ChargebackRow | undefined>;
  insertChargeback(row: ChargebackRow): Promise<void>;
  saveChargebackStatus(id: string, status: ChargebackRow["status"], closedAt?: Date): Promise<void>;
  /** Open disputes on the vendor's orders, held back from its payouts (§13). */
  openChargebackCents(vendorId: string): Promise<number>;

  connectAccount(vendorId: string): Promise<string | undefined>;
  /** The vendor a connected account belongs to (Connect events name the account). */
  vendorByConnectAccount(accountId: string): Promise<string | undefined>;
  insertConnectAccount(vendorId: string, accountId: string): Promise<void>;
  payouts(
    vendorId: string,
    filter: { statuses?: PayoutRow["status"][] | undefined; from?: string; to?: string },
    after: string | undefined,
    limit: number,
  ): Promise<PayoutRow[]>;
  payoutFor(vendorId: string, periodFrom: string, periodTo: string): Promise<PayoutRow | undefined>;
  insertPayout(row: PayoutRow): Promise<void>;
  savePayout(row: PayoutRow): Promise<void>;
  /** The vendor's captured holds within a period, for statements and earnings. */
  vendorSales(vendorId: string, from: Date, to: Date): Promise<HoldRow[]>;

  /** Serialises writes under one key (an advisory lock for the transaction). */
  lockKey(method: string, key: string): Promise<void>;
  keyed(method: string, key: string): Promise<KeyedRow | undefined>;
  /** Refuses IDEMPOTENCY_KEY_REUSED when the key is already taken. */
  putKeyed(method: string, key: string, row: KeyedRow): Promise<void>;

  writeEvent(envelope: Envelope): Promise<void>;
  /** True the first time this Stripe event id is seen. */
  recordStripeEvent(eventId: string, type: string): Promise<boolean>;
  /** True the first time this queue event id is seen (packages/sdk processOnce). */
  recordEvent(eventId: string): Promise<boolean>;
}

export interface Store {
  tx<T>(actor: Actor, work: (tx: Tx) => Promise<T>, access?: "read" | "write"): Promise<T>;
}
