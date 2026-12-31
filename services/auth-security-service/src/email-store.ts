/**
 * The emailed code's data (D-076, D-081 C8, D-082 3.6, D-094; migration 0014). The address itself
 * is user-service's (D-094 item 1): this service keeps only its keyed hash (`email_factors`).
 * Each challenge is bound to its link and person; only HMAC(OTP_PEPPER, `<id>:<code>`) is kept. A
 * right code records, in the statement that ends the challenge, the hash of the one-time pass that
 * browser got and the email factor that passed. Every wrong try is also a row of its own
 * (`email_code_failures`), so the lock across challenges (D-094 item 2) cannot be reset by
 * starting a new code.
 */

/** The lock across challenges (D-094 item 2): this many wrong codes within the hours lock it. */
export const EMAIL_CODE_LOCK_WRONG = 10;
export const EMAIL_CODE_LOCK_HOURS = 24;

/** A confirmed email that counts as a reset factor now. */
export interface CountingEmail {
  id: string;
  addressHash: string;
  /** The EMAIL_HASH_KEY version that made `addressHash` (D-095 item 2). */
  keyVersion: number;
}

export interface NewEmailChallenge {
  id: string;
  userId: string;
  linkId: string;
  codeHash: string;
  expiresAt: Date;
  /** The tap that asks for it (D-251; migration 0056); undefined for a page that sends none. */
  idempotencyKey?: string | undefined;
}

/** A code taken to be handed over to notification-service (D-251). */
export interface HandoverClaim {
  codeHash: string;
  expiresAt: Date;
  /** Which time this is, 1 for the first. */
  handovers: number;
}

export interface EmailChallengeRow {
  id: string;
  userId: string;
  linkId: string;
  codeHash: string;
  expiresAt: Date;
  attempts: number;
}

/** What a pass is checked and used against: its link, its person and its hash. */
export interface EmailPassUse {
  linkId: string;
  userId: string;
  passHash: string;
}

export interface EmailStore {
  /** The person's confirmed email that counts (confirmed, not removed, its factor counting). */
  countingEmail(userId: string): Promise<CountingEmail | undefined>;
  /**
   * The person's confirmed emails whose address user-service is to drop (D-100 item 2): superseded
   * by a newer counting one, or cancelled (a freeze, undo or cancel). Not removed yet.
   */
  droppable(userId: string): Promise<string[]>;
  /** Removes it once user-service dropped its address, so a failed drop is retried later. */
  removeDropped(emailId: string): Promise<void>;
  /** Whether the emailed code is locked: 10 wrong codes within 24 hours, for 24 hours. */
  locked(userId: string): Promise<boolean>;
  /**
   * Starts a challenge under the person's lock: refused (`limit`) when `maxSends` were started
   * since `since`; otherwise the link's earlier live challenges end and this one is kept.
   *
   * With a key this link has used before and a live challenge on the link, nothing is made, ended or
   * counted, and that challenge is answered instead, before the limit is asked (D-251): the key's
   * own, or the newer one that replaced it. Two taps at once take turns under the same lock.
   */
  startChallenge(
    challenge: NewEmailChallenge,
    maxSends: number,
    since: Date,
  ): Promise<"started" | "limit" | { id: string; expiresAt: Date }>;
  /**
   * Takes a challenge with a key to be handed over, and counts it, in one statement: undefined when
   * there is nothing to hand over (no key, handed over already, ended, expired), it was taken `max`
   * times, or it is too early: the first time at once, the next not before `gapSeconds` from the
   * challenge's start, the one after not before twice that.
   */
  claimHandover(id: string, max: number, gapSeconds: number): Promise<HandoverClaim | undefined>;
  /** notification-service said it sent it: it is never handed over again. */
  markHandedOver(id: string): Promise<void>;
  /** Ends a challenge whose email could not be sent: it can never pass. */
  endChallenge(id: string): Promise<void>;
  /** The link's live challenge (not ended, not past its time), the newest. */
  liveChallenge(linkId: string): Promise<EmailChallengeRow | undefined>;
  /**
   * One wrong try: the challenge's count goes up (it ends at `maxAttempts`) and a failure row is
   * kept for the lock. Under the person's lock, with the 10-in-24-hours lock checked again in the
   * same transaction, so parallel tries never count past it: `locked` then, and nothing counted.
   * `undefined` when the challenge was no longer live.
   */
  recordWrong(
    challengeId: string,
    userId: string,
    maxAttempts: number,
  ): Promise<{ attempts: number; ended: boolean } | "locked" | undefined>;
  /**
   * A right code: ends the challenge and records the pass in one statement, only while it is
   * live and under `maxAttempts`; under the person's lock, with the lock checked again (`locked`).
   * `ended` when it was no longer live (used, ended, expired).
   */
  recordPass(pass: {
    challengeId: string;
    userId: string;
    emailFactorId: string;
    passHash: string;
    passExpiresAt: Date;
    maxAttempts: number;
  }): Promise<"recorded" | "locked" | "ended">;
  /** A pass is valid: this link's and person's, unused, not voided, not expired, its email counting. */
  passValid(use: EmailPassUse): Promise<boolean>;
  /** Uses a valid pass, once. */
  usePass(use: EmailPassUse): Promise<boolean>;
}
