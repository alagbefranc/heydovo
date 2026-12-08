import type {
  BlockKind,
  Envelope,
  LinkPurpose,
  OtpPurpose as OtpPurposeSchema,
  RefType,
  StaffApprovalAction as StaffApprovalActionSchema,
  StaffRole,
  VaultAction,
} from "@heydovo/contracts";
import type { z } from "zod";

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
  /** The card amount: the link's amount less 100 cents a point used (D-156). */
  amountCents: number;
  summaryHash: string;
  /** The Dovo Points the PIN approved, 0 to 3 (D-156, D-102). */
  pointsUsed: number;
  /** The saved card chosen on the page; undefined: the default card (D-156). */
  savedCardId: string | undefined;
  validMinutes: number;
}

export interface ApprovalBound {
  userId: string;
  refType: RefType;
  refId: string;
  amountCents: number;
  /** 0 when the caller named no points: absent and 0 are the same (D-156). */
  pointsUsed: number;
  savedCardId: string | undefined;
}

/** What a Vault pass is bound to (D-156 item 3): the user, the action and, for two, the card. */
export interface VaultPassBound {
  userId: string;
  action: VaultAction;
  cardId: string | undefined;
}

/** A Vault pass as `verifyVaultPin` stores it (infra/db/migrations/0036). */
export interface NewVaultPass extends VaultPassBound {
  id: string;
  /** SHA-256 (hex) of the pass: the pass itself is never stored. */
  passHash: string;
  linkId: string;
  validMinutes: number;
}

export type OtpPurpose = z.infer<typeof OtpPurposeSchema>;
export type StaffApprovalAction = z.infer<typeof StaffApprovalActionSchema>;

/** A link as `createSecureLink` stores it (slice 3). Only the token's SHA-256 is kept. */
export interface NewLink {
  id: string;
  tokenHash: string;
  userId: string;
  purpose: LinkPurpose;
  refType: RefType | undefined;
  refId: string | undefined;
  amountCents: number | undefined;
  summaryHash: string | undefined;
  validMinutes: number;
  /** The service that asked for it (its entrypoint's caller). */
  issuedBy: string;
  idempotencyKey: string;
}

/** A link found by its issuer's idempotency key: what a retry must match. */
export interface IssuedLink {
  id: string;
  userId: string;
  purpose: string;
  refType: RefType | undefined;
  refId: string | undefined;
  amountCents: number | undefined;
  summaryHash: string | undefined;
}

/** Why a freeze was set (blocks.cause). Only the owner's own "That wasn't me" exists so far. */
/** `factor_cancel`: the factor-cancel page's freeze, staff-only (D-097 item 5). */
/** `factor_undo`: the factor-undo page's freeze, staff-only (D-094 item 6). */
export type FreezeCause = "not_me" | "factor_cancel" | "factor_undo";

/** A block as a lift reads it, locked for the transaction. */
export interface LockedBlock extends BlockRow {
  liftedBy: string | undefined;
  /** Undefined for every kind but `frozen`, and for a freeze of unknown cause. */
  cause: string | undefined;
  liftKey: string | undefined;
}

/** What `security_events` records (append only). `detail` never holds a code, PIN or token. */
export interface SecurityEvent {
  subjectType: "user" | "staff_phone";
  subjectId: string;
  kind: "frozen" | "unfrozen" | "block_lifted";
  detail: Readonly<Record<string, string | number | boolean | readonly string[]>>;
}

export interface OtpRow {
  id: string;
  phoneE164: string;
  userId: string | undefined;
  linkId: string | undefined;
  purpose: OtpPurpose;
  /** HMAC-SHA256 (hex) of the challenge id and the code, keyed with OTP_PEPPER. Never logged. */
  codeHash: string;
  createdAt: Date;
  expiresAt: Date;
  attempts: number;
  consumedAt: Date | undefined;
}

export interface NewOtp {
  id: string;
  phoneE164: string;
  userId: string | undefined;
  linkId: string | undefined;
  purpose: OtpPurpose;
  codeHash: string;
  idempotencyKey: string;
  validMinutes: number;
}

/** What a staff approval is bound to (docs/ALGORITHMS.md §20; slice 4, infra/db/migrations/0010). */
export interface StaffApprovalBound {
  action: StaffApprovalAction;
  refType: "order" | "booking" | "block" | "chargeback" | "user";
  refId: string;
  amountCents: number | undefined;
}

export interface NewStaffApproval extends StaffApprovalBound {
  id: string;
  /** SHA-256 (hex) of the approval id: the id itself is never stored. */
  approvalHash: string;
  staffId: string;
  idempotencyKey: string;
  validHours: number;
}

/** A staff approval as a redemption reads it, locked, with its approver's role now. */
export interface StaffApprovalRow extends StaffApprovalBound {
  id: string;
  /** SHA-256 (hex) of the approval id. */
  approvalHash: string;
  staffId: string;
  expiresAt: Date;
  redeemedAt: Date | undefined;
  redeemKey: string | undefined;
  /** How many approvals were redeemed together (1 = alone, which the daily cap counts). */
  redeemedWith: number | undefined;
  /** Set when a new incident on the block made a lift approval stale (a re-freeze). */
  voidedAt: Date | undefined;
  /** The approver's role in `staff_roles` now; undefined when they no longer have a record. */
  approverRole: StaffRole | undefined;
}

/** A row of `authsec.link_consumptions` (D-172): the first answer `consumeSecureLinks` gave a key. */
export interface LinkConsumption {
  userId: string;
  idempotencyKey: string;
  purpose: LinkPurpose;
  refType: RefType;
  refId: string;
  consumed: number;
}
export type KeptConsumption = Pick<LinkConsumption, "refId" | "consumed">;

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
  /**
   * A right PIN: the count drops to the wrong tries still kept on the user's live `vault` links
   * (D-156 item 10; 0 when there are none), never below them.
   */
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

  // The Vault (D-156; infra/db/migrations/0036).
  /** One more wrong try typed on this `vault` link: kept in §7's count until it expires (item 10). */
  countVaultWrongPin(linkId: string): Promise<void>;
  insertVaultPass(pass: NewVaultPass): Promise<{ expiresAt: Date }>;
  /**
   * Voids the user's Vault passes still within their 5 minutes, redeemed or not, so neither a
   * redemption nor a same-key retry answers yes after a PIN reset (item 11); how many.
   */
  voidVaultPasses(userId: string): Promise<number>;
  /** Clears the wrong tries kept on the user's `vault` links (a PIN reset, item 13); how many links. */
  clearVaultWrongPins(userId: string): Promise<number>;
  insertBlock(userId: string, kind: BlockKind, until: Date | undefined): Promise<void>;
  /** Lifts the user's active blocks of these kinds; returns the kinds lifted. */
  liftBlocks(userId: string, kinds: readonly BlockKind[]): Promise<BlockKind[]>;
  /** Writes an event to `authsec.outbox` in this transaction (packages/sdk outbox). */
  writeEvent(envelope: Envelope): Promise<void>;

  // Slice 3 (infra/db/migrations/0009).
  /** A transaction-level advisory lock on `key`, so one subject's counted requests take turns. */
  lockSubject(key: string): Promise<void>;
  findIssuedLink(issuedBy: string, idempotencyKey: string): Promise<IssuedLink | undefined>;
  /** A retry of a create: a new token for the same link, only while it is unused, unexpired and unconfirmed. */
  rekeyLink(linkId: string, tokenHash: string): Promise<{ expiresAt: Date } | undefined>;
  /** Links of these purposes `issuedBy` created for the user in the last `sinceMinutes`. */
  countLinks(
    userId: string,
    purposes: readonly LinkPurpose[],
    issuedBy: string,
    sinceMinutes: number,
  ): Promise<number>;
  /** A live (unused, unexpired) link of this purpose exists for the user. */
  liveLinkExists(userId: string, purpose: LinkPurpose): Promise<boolean>;
  /** Undefined when the issuer's key was taken meanwhile (nothing written). */
  insertLink(link: NewLink): Promise<{ expiresAt: Date } | undefined>;
  /** Voids the user's live links of these purposes (from `issuedBy` only, when given); returns how many. */
  voidLinks(
    userId: string,
    purposes: readonly LinkPurpose[],
    issuedBy: string | undefined,
  ): Promise<number>;
  /**
   * Ends the user's live, unused links of this purpose bound to this ref (D-169 M2): used, and
   * voided too when `voided` (a revised price), not when used up by order-booking
   * (`consumeSecureLinks`). Returns how many.
   */
  endRefLinks(
    userId: string,
    purpose: LinkPurpose,
    refType: RefType,
    refId: string,
    voided: boolean,
  ): Promise<number>;
  /** `consumeSecureLinks`' kept answer for this user's key (migration 0042; D-172). */
  findConsumption(userId: string, idempotencyKey: string): Promise<KeptConsumption | undefined>;
  /**
   * Keeps a consume's answer. A plain insert: when the key is taken (a racing call, SQLSTATE 23505
   * on `link_consumptions_key`) it throws, so the whole transaction, its UPDATE with it, rolls back.
   */
  insertConsumption(row: LinkConsumption): Promise<void>;
  insertFreeze(userId: string, cause: FreezeCause): Promise<string>;
  /** The user's active freezes, locked, oldest first. */
  activeFreezes(userId: string): Promise<{ id: string; cause: string | undefined; setAt: Date }[]>;
  /**
   * SIM-change blocks staff have not lifted, set at or after `since` (all when undefined), and
   * still running at `runningAt` (no `until`, or `until` after it).
   */
  unliftedSimChanges(userId: string, since: Date | undefined, runningAt: Date): Promise<number>;
  /** Lifts the user's active "That wasn't me" freezes; returns their ids. */
  liftOwnFreezes(userId: string): Promise<string[]>;
  blockForUpdate(blockId: string): Promise<LockedBlock | undefined>;
  /** A staff lift: false when the block was no longer active. */
  liftBlock(blockId: string, staffId: string, reason: string, liftKey: string): Promise<boolean>;
  insertSecurityEvent(event: SecurityEvent): Promise<void>;
  /** A freeze voids the person's live passkey registration tickets (D-093 review M-b). */
  voidPasskeyTickets(userId: string): Promise<number>;
  /**
   * Cancels the person's factors that do not count yet: a freeze, or the factor-cancel link. Returns
   * the confirmed emails whose addresses user-service is to drop (D-100 item 2).
   */
  cancelPendingFactors(userId: string, by: "freeze" | "customer"): Promise<string[]>;
  /**
   * Removes the person's factors of this kind (D-079, D-099 item 2): the passkeys that count or are
   * superseded (never one still waiting), or every email with its loose ends. Returns how many.
   */
  removeFactors(userId: string, factor: "passkey" | "email"): Promise<number>;
  /** D-081 C16: 3 factor pages per 7 days once a first factor added later was cancelled. */
  factorPagesLimited(userId: string): Promise<boolean>;
  /** A freeze: the person's live emailed codes end and their unused passes are voided (D-094). */
  voidEmailCodes(userId: string): Promise<number>;
  /** One-time codes started for this number in the last `sinceMinutes`. */
  otpCountSince(phoneE164: string, sinceMinutes: number): Promise<number>;
  otpByKey(phoneE164: string, idempotencyKey: string): Promise<OtpRow | undefined>;
  /** Ends this number's open codes for the purpose and link (a new one replaces them). */
  otpCancelOpen(
    phoneE164: string,
    purpose: OtpPurpose,
    linkId: string | undefined,
  ): Promise<number>;
  otpInsert(otp: NewOtp): Promise<{ expiresAt: Date }>;
  otpForUpdate(challengeId: string): Promise<OtpRow | undefined>;
  /** One more wrong try; at `maxAttempts` the challenge is spent. */
  otpFail(challengeId: string, maxAttempts: number): Promise<{ attempts: number; spent: boolean }>;
  /** Wrong holder PINs on this number's codes over the last 24 hours (D-106). */
  holderPinFailures(phoneE164: string): Promise<number>;
  /** Counts one wrong holder PIN on a live challenge; answers the number's 24-hour total (D-106). */
  holderPinFail(challengeId: string, phoneE164: string): Promise<number>;
  /** Spends a live challenge once (a right code, or a cancel); false when already spent or expired. */
  otpConsume(challengeId: string): Promise<boolean>;
  /** Marks a live, unused link as confirmed by a one-time code. */
  linkOtpVerified(linkId: string): Promise<boolean>;

  // Slice 4 (infra/db/migrations/0010): staff approvals.
  /** Undefined when the staff member's key was taken meanwhile (nothing written). */
  insertStaffApproval(approval: NewStaffApproval): Promise<{ expiresAt: Date } | undefined>;
  /** The approval a staff member made under this idempotency key, if any. */
  staffApprovalByKey(
    staffId: string,
    idempotencyKey: string,
  ): Promise<StaffApprovalRow | undefined>;
  /** The approvals with these id hashes, locked in id order, each with its approver's current role. */
  staffApprovalsForUpdate(approvalHashes: readonly string[]): Promise<StaffApprovalRow[]>;
  /**
   * The id hashes of the approvals already redeemed under this key: the lift's (`lift`) or the
   * wallet's (every other action), so a key is bound to one set of ids.
   */
  staffApprovalHashesByRedeemKey(redeemKey: string, lift: boolean): Promise<string[]>;
  /** Voids the open (unredeemed, unvoided) lift approvals of these blocks; returns how many. */
  voidLiftApprovals(blockIds: readonly string[]): Promise<number>;
  /** Redeems these live, unredeemed, unvoided approvals together; returns how many it redeemed. */
  redeemStaffApprovals(
    ids: readonly string[],
    redeemKey: string,
    redeemedWith: number,
  ): Promise<number>;
  /** What this staff member approved alone (refunds redeemed by one approval) in the last `hours`. */
  staffSoloRefundsSince(staffId: string, hours: number): Promise<number>;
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
  /**
   * Redeems a Vault pass once (D-156): true when it was live, unredeemed and not voided and bound to
   * this user, action and card (it is then redeemed with `redeemKey`), or when it was redeemed with
   * this same `redeemKey` and bound the same and is still within its 5 minutes (the wallet's retry);
   * in both cases only while the PIN is not LOCKED or RESET_REQUIRED and no SIM-change block or
   * `inactive_reset` is active (D-156 item 15), and, for a change, while no freeze or post-reset cap
   * is active either (item 14).
   */
  redeemVaultPass(passHash: string, bound: VaultPassBound, redeemKey: string): Promise<boolean>;
}
