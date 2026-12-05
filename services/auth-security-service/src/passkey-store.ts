import type { Envelope } from "@heydovo/contracts";

/**
 * Where passkeys, their checks and registration tickets live (D-076, D-081 B2, D-093; migration
 * 0013): `authsec.passkeys`, `authsec.factor_state`, `authsec.webauthn_challenges` and
 * `authsec.passkey_tickets`. Postgres in src/db.ts, a memory twin in test/passkey-helpers.ts that
 * keeps the same rules.
 */

/**
 * A passkey that counts for this person now (`countingPasskeys`): of this environment's relying
 * party, not revoked, not flagged, its factor counting and not cancelled.
 */
export interface PasskeyRow {
  id: string;
  userId: string;
  /** The credential id, base64url, as the browser names it. */
  credentialId: string;
  /** The COSE public key the passkey was registered with. Never a private key. */
  publicKey: Uint8Array;
  signCount: number;
  rpId: string;
  transports: string[];
}

export type Ceremony = "register" | "assert";

/** How many unused challenges one link (or ticket) keeps per ceremony; a new one ends the oldest. */
export const LIVE_CHALLENGES = 3;

/** A check's challenge is bound to its secure link; a registration's to its ticket. */
export type ChallengeOwner = { linkId: string } | { ticketId: string };

export interface NewChallenge {
  id: string;
  userId: string;
  owner: ChallengeOwner;
  ceremony: Ceremony;
  /** SHA-256 (hex) of the challenge sent to the browser: the challenge itself is never stored. */
  challengeHash: string;
  expiresAt: Date;
}

export interface LiveChallenge {
  id: string;
  userId: string;
  challengeHash: string;
}

/** A check that verified: its challenge, the passkey, its sign count and the browser's pass. */
export interface PassRecord {
  challengeId: string;
  passkeyId: string;
  newSignCount: number;
  /** SHA-256 (hex) of the one-time pass handed to the browser. */
  passHash: string;
  passExpiresAt: Date;
}

/** Where a pass may be used: its link, its person, and this environment's relying party. */
export interface PassUse {
  linkId: string;
  userId: string;
  passHash: string;
  rpId: string;
}

export interface NewTicket {
  id: string;
  userId: string;
  setupLinkId: string;
  /** SHA-256 (hex) of the ticket handed to the setup page. */
  tokenHash: string;
  expiresAt: Date;
  /**
   * A resumed setup while a factor already counts (D-147): the ticket registers no passkey, and the
   * email it gives waits 72 hours, as one from the factor page.
   */
  emailOnly?: boolean;
}

export interface TicketRow {
  id: string;
  userId: string;
  expiresAt: Date;
  usedAt: Date | undefined;
  /** The ticket's email use (D-096 item 2): the setup page also gives one email with it. */
  emailUsedAt: Date | undefined;
  /** From the factor page, or `emailOnly`: what it adds waits 72 hours (D-079, D-147). */
  waits: boolean;
  /** A resumed setup while a factor already counts: no passkey, its email waits (D-147). */
  emailOnly: boolean;
}

export interface NewPasskey {
  id: string;
  userId: string;
  credentialId: string;
  publicKey: Uint8Array;
  signCount: number;
  rpId: string;
  transports: string[];
}

export interface PasskeyStore {
  /** The person's passkeys that count now for this relying party. No cap. */
  countingPasskeys(userId: string, rpId: string): Promise<PasskeyRow[]>;
  /**
   * A fresh challenge for its link (or ticket) and ceremony. The owner keeps at most
   * LIVE_CHALLENGES unused ones: the oldest beyond that are ended in the same transaction.
   */
  startChallenge(challenge: NewChallenge): Promise<void>;
  /** The owner's unused, unexpired challenges of that ceremony. Reading uses nothing. */
  liveChallenges(owner: ChallengeOwner, ceremony: Ceremony): Promise<LiveChallenge[]>;
  /**
   * One transaction: claims the challenge and records the pass (one atomic statement), then
   * compares the sign count with the stored one, locked: `lost` when the challenge was used or
   * expired meanwhile (a double post: nothing flagged); `regressed` when the count went back (a
   * cloned authenticator, D-081 B2): the claim is rolled back, the passkey flagged (it stops
   * counting) and `passkey_counter_regressed` written; otherwise the new count kept, `passed`.
   */
  recordPass(pass: PassRecord): Promise<"passed" | "lost" | "regressed">;
  /** The person has a flagged passkey whose factor counts, for this relying party (D-093 review L-a). */
  hasFlagged(userId: string, rpId: string): Promise<boolean>;
  /** The pass is live: unused, unexpired, on this link and person, its passkey still counting. */
  passValid(use: PassUse): Promise<boolean>;
  /** Uses a live pass once (atomic). False when it is not live. */
  usePass(use: PassUse): Promise<boolean>;
  issueTicket(ticket: NewTicket): Promise<void>;
  findTicketByHash(tokenHash: string): Promise<TicketRow | undefined>;
  /**
   * Registers a passkey in one transaction: uses the ticket and the challenge, adds the passkey
   * and its factor, counting at once (a factor added at setup, D-079) or, with `added` (its
   * `security.factor_added`, written to the outbox), waiting. `used` when the ticket or challenge
   * was used meanwhile, `duplicate` when the credential is already registered.
   */
  register(
    ticketId: string,
    challengeId: string,
    passkey: NewPasskey,
    added?: Envelope,
  ): Promise<"ok" | "used" | "duplicate">;
}
