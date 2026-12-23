import type {
  DisputeLiableParty,
  DisputeOutcome,
  DisputeReason,
  DisputeStatus,
  Envelope,
  Locale,
  RefType,
  VendorStatus,
} from "@heydovo/contracts";
import type { z } from "zod";

/**
 * What the methods need from the database, one transaction at a time (src/db.ts is the Postgres
 * implementation; test/memory-store.ts the in-memory one). The rules live in the callers; these
 * are plain reads and writes, so the two implementations cannot disagree on a rule.
 */

/** Who a transaction acts for (docs/RLS_POLICIES.md: the context `withActor` sets). */
export type Actor =
  | { kind: "user"; userId: string }
  | { kind: "vendor"; vendorId: string; role: string; status: VendorStatus }
  | { kind: "staff"; role: string }
  | { kind: "system" };

export interface RefRow {
  refType: RefType;
  refId: string;
  ref: string;
  userId?: string | undefined;
  vendorId: string;
  fulfilledAt?: Date | undefined;
  completedAt?: Date | undefined;
  createdAt: Date;
}

export interface ReviewRow {
  id: string;
  refType: RefType;
  refId: string;
  /** The short ref people see, copied from the ref (the vendor never reads `refs`). */
  ref: string;
  userId?: string | undefined;
  vendorId: string;
  rating: number;
  text?: string | undefined;
  lang?: Locale | undefined;
  status: "published" | "hidden";
  hiddenBy?: "moderation" | "staff" | undefined;
  hiddenReason?: string | undefined;
  vendorReply?: string | undefined;
  vendorReplyHeld: boolean;
  vendorRepliedAt?: Date | undefined;
  repliedBy?: string | undefined;
  createdAt: Date;
}

export interface DisputeRow {
  id: string;
  refType: RefType;
  refId: string;
  userId?: string | undefined;
  vendorId: string;
  reason: z.infer<typeof DisputeReason>;
  description?: string | undefined;
  evidenceKeys: string[];
  status: z.infer<typeof DisputeStatus>;
  outcome?: z.infer<typeof DisputeOutcome> | undefined;
  refundCents?: number | undefined;
  liable?: z.infer<typeof DisputeLiableParty> | undefined;
  resolvedBy?: string | undefined;
  resolutionNote?: string | undefined;
  approvalCount?: number | undefined;
  vendorDueAt: Date;
  slaDueAt: Date;
  vendorLapsedAt?: Date | undefined;
  slaFlaggedAt?: Date | undefined;
  createdAt: Date;
  updatedAt: Date;
  resolvedAt?: Date | undefined;
  evidenceErasedAt?: Date | undefined;
}

export interface MessageRow {
  id: string;
  disputeId: string;
  authorType: "customer" | "vendor" | "staff";
  authorId: string;
  text: string;
  evidenceKeys: string[];
  at: Date;
}

export interface ChargebackRow {
  caseId: string;
  userId?: string | undefined;
  refType: "order" | "booking" | "topup";
  refId: string;
  amountCents: number;
  evidenceDueAt: Date;
  openedAt: Date;
  closedAt?: Date | undefined;
  outcome?: "won" | "lost" | undefined;
}

export interface KeyedRow {
  requestHash: string;
  response: unknown;
}

/** Whose keyed answer it is (RLS: each actor reads only its own). */
export interface KeyOwner {
  userId?: string | undefined;
  vendorId?: string | undefined;
}

export interface VendorReviewQuery {
  vendorId: string;
  statuses?: ("published" | "hidden")[] | undefined;
  from?: Date | undefined;
  /** Exclusive. */
  to?: Date | undefined;
  /** The last review of the previous page (newest first). */
  after?: { createdAt: Date; id: string } | undefined;
  limit: number;
}

export interface Tx {
  ref(refType: RefType, refId: string): Promise<RefRow | undefined>;
  /** Inserts the ref, or keeps the one already there (first writer wins). */
  upsertRef(row: RefRow): Promise<void>;
  /** Sets the fulfilment and completion times, each only once. */
  markRef(
    refType: RefType,
    refId: string,
    at: { fulfilledAt?: Date; completedAt?: Date },
  ): Promise<void>;

  reviewByRef(refType: RefType, refId: string): Promise<ReviewRow | undefined>;
  review(id: string, lock?: boolean): Promise<ReviewRow | undefined>;
  insertReview(row: ReviewRow): Promise<void>;
  /** Writes the status, hide and reply columns back. */
  saveReview(row: ReviewRow): Promise<void>;
  vendorReviews(query: VendorReviewQuery): Promise<ReviewRow[]>;

  disputeByRef(refType: RefType, refId: string): Promise<DisputeRow | undefined>;
  dispute(id: string, lock?: boolean): Promise<DisputeRow | undefined>;
  insertDispute(row: DisputeRow): Promise<void>;
  /** Writes every mutable column back. */
  saveDispute(row: DisputeRow): Promise<void>;
  insertMessage(row: MessageRow): Promise<void>;
  messages(disputeId: string): Promise<MessageRow[]>;
  /** Awaiting the vendor past its 48 hours, not marked yet (100 at most, locked, skip locked). */
  vendorLapsed(now: Date): Promise<DisputeRow[]>;
  /** Not closed, past the SLA, not flagged yet (100 at most, locked, skip locked). */
  slaOverdue(now: Date): Promise<DisputeRow[]>;
  /**
   * Evidence not erased yet and due: closed before `before` (24 months, D-060), or the customer
   * erased and closed before `erasedBefore` (the chargeback window, §22); never with an open
   * chargeback on the same ref (100 at most).
   */
  evidenceDue(before: Date, erasedBefore: Date): Promise<DisputeRow[]>;
  /** The message photos kept past an erasure (`evidence_retained`) for these disputes. */
  retainedKeys(disputeIds: string[]): Promise<string[]>;
  /** Clears the keys of the disputes and their messages, and drops their retained photos. */
  markEvidenceErased(disputeIds: string[], at: Date): Promise<void>;

  chargeback(caseId: string): Promise<ChargebackRow | undefined>;
  insertChargeback(row: ChargebackRow): Promise<void>;
  closeChargeback(caseId: string, outcome: "won" | "lost", at: Date): Promise<void>;

  /** An open dispute or an open chargeback of this customer (a legal hold, D-059). */
  userHeld(userId: string): Promise<boolean>;
  /**
   * Every evidence key of the customer's disputes closed before `closedBefore` (past the
   * chargeback window) and of their messages, not erased yet.
   */
  userEvidence(
    userId: string,
    closedBefore: Date,
  ): Promise<{ disputeIds: string[]; keys: string[] }>;
  /**
   * The customer's part (§22): the link from each review and ref to them, a hidden review's text,
   * each dispute's description and resolution note, the dispute messages (their photos still in
   * the chargeback window kept first in `evidence_retained`); the outcomes stay.
   */
  anonymiseUser(userId: string): Promise<void>;
  /**
   * This customer's erasure is complete (a late event then keeps no link to them). Not while it is
   * pending: a chargeback that arrives then must still hold it (D-059).
   */
  userErased(userId: string): Promise<boolean>;
  requestErasure(userId: string, at: Date): Promise<void>;
  completeErasure(userId: string, at: Date): Promise<void>;
  /** Erasures not completed yet (100 at most, oldest first). */
  pendingErasures(): Promise<string[]>;
  /** Removes keyed answers older than `before`. */
  purgeKeyed(before: Date): Promise<number>;

  /**
   * Serialises writes under one key (an advisory lock for the transaction). Waits for whoever holds
   * it, 30 seconds at most, then fails.
   */
  lockKey(method: string, key: string): Promise<void>;
  keyed(method: string, key: string): Promise<KeyedRow | undefined>;
  /** Refuses IDEMPOTENCY_KEY_REUSED when the key is already taken (another actor's included). */
  putKeyed(method: string, key: string, owner: KeyOwner, row: KeyedRow): Promise<void>;

  writeEvent(envelope: Envelope): Promise<void>;
  /** True the first time this event id is seen (packages/sdk processOnce). */
  recordEvent(eventId: string): Promise<boolean>;
}

export interface Store {
  tx<T>(actor: Actor, work: (tx: Tx) => Promise<T>, access?: "read" | "write"): Promise<T>;
}
