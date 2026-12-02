import type { BlockKind, Envelope, RefType } from "@heydovo/contracts";

import type { BlockRow } from "./store";

/**
 * What slice 2 uses of `authsec` (infra/db/migrations/0008): `pins`, `pin_approvals`, and through
 * them `secure_links` (single use), `blocks` and `outbox`. The Postgres implementation is
 * src/db.ts (`postgresPinStore`); tests use an in-memory one (test/pin-helpers.ts).
 */

export interface PinRow {
  userId: string;
  /** A PHC string (argon2id). Never logged, never returned to a caller. */
  pinHash: string;
  pepperVersion: number;
  setAt: Date;
  failedAttempts: number;
  lockedAt: Date | undefined;
  resetRequiredAt: Date | undefined;
  resetAt: Date | undefined;
  /** The last successful PIN check of any kind. */
  lastVerifiedAt: Date | undefined;
  /** The last wallet spend approved with the PIN (a `pin_approve` link). */
  lastSpendAt: Date | undefined;
}

/** A link as its single use consumed it, with the fields an approval is bound to. */
export interface UsedLink {
  id: string;
  userId: string;
  refType: RefType | undefined;
  refId: string | undefined;
  amountCents: number | undefined;
  summaryHash: string | undefined;
}

export interface NewApproval {
  id: string;
  /** SHA-256 (hex) of the approval id: the id itself is never stored. */
  approvalHash: string;
  linkId: string;
  userId: string;
  refType: RefType;
  refId: string;
  amountCents: number;
  summaryHash: string;
  validMinutes: number;
}

export interface ApprovalBound {
  userId: string;
  refType: RefType;
  refId: string;
  amountCents: number;
}

/** One transaction (read write, or read only), with the system context set (src/db.ts). */
export interface PinTx {
  /** The PIN row, locked until the transaction ends (`for update`) so PIN tries take turns. */
  pinForUpdate(userId: string): Promise<PinRow | undefined>;
  /** The user's active blocks of these kinds (not lifted, not past `until`), newest first. */
  activeBlocks(userId: string, kinds: readonly BlockKind[]): Promise<BlockRow[]>;
  /** Approvals counted against the post-reset cap since `since`: redeemed, or still live. */
  spentSince(userId: string, since: Date): Promise<number>;
  /** False when the user already has a PIN (nothing written). */
  insertPin(userId: string, phc: string, pepperVersion: number): Promise<boolean>;
  /** One more wrong try; locks at `lockAt`. Returns the count and whether it is now locked. */
  recordFailure(
    userId: string,
    lockAt: number,
  ): Promise<{ failedAttempts: number; locked: boolean }>;
  recordSuccess(userId: string, spend: boolean): Promise<void>;
  /** The pepper-rotation re-hash, only if the row still has `fromVersion`. */
  rehash(userId: string, phc: string, pepperVersion: number, fromVersion: number): Promise<void>;
  /** A PIN reset: the new hash, the tries and the lock and reset-required marks cleared. */
  replacePin(userId: string, phc: string, pepperVersion: number): Promise<void>;
  /** Uses a live, unused link once (atomic); undefined when it was used or has expired. */
  useLink(linkId: string): Promise<UsedLink | undefined>;
  insertApproval(approval: NewApproval): Promise<{ expiresAt: Date }>;
  /** Voids the user's unredeemed, unvoided approvals (a reset); returns how many. */
  voidApprovals(userId: string): Promise<number>;
  insertBlock(userId: string, kind: BlockKind, until: Date | undefined): Promise<void>;
  /** Lifts the user's active blocks of these kinds; returns the kinds lifted. */
  liftBlocks(userId: string, kinds: readonly BlockKind[]): Promise<BlockKind[]>;
  /** Writes an event to `authsec.outbox` in this transaction (packages/sdk outbox). */
  writeEvent(envelope: Envelope): Promise<void>;
}

export interface PinStore {
  findPin(userId: string): Promise<PinRow | undefined>;
  transaction<T>(work: (tx: PinTx) => Promise<T>, access?: "read" | "write"): Promise<T>;
  /**
   * Redeems an approval once (docs/ALGORITHMS.md §8): true when it was live, unredeemed and not
   * voided and every bound field matches (it is then redeemed with `redeemKey`), or when it was
   * already redeemed with this same `redeemKey` and the same bound fields (a retry); and in both
   * cases only while the user's PIN is not LOCKED or RESET_REQUIRED and no freeze is active.
   */
  redeemApproval(approvalHash: string, bound: ApprovalBound, redeemKey: string): Promise<boolean>;
}
