import {
  authSecurityEvents,
  E164,
  IdempotencyKey,
  LinkToken,
  OtpCode,
  OtpPurpose,
  Pin,
  Uuid,
} from "@heydovo/contracts";
import type { LinkPurpose, Locale, Settings } from "@heydovo/contracts";
import { z } from "zod";

import { writeOutboxEvent } from "./outbox-events";
import { uuidv7 } from "./lib/ids";
import { sha256Hex } from "./links";
import type { LinkDeps } from "./links";
import type { PinHasher } from "./pin-hash";
import type { OtpPurpose as OtpPurposeName, OtpRow, PinStore, PinTx } from "./pin-store";
import { invariant, refuse } from "./refuse";
import type { LinkRow } from "./store";
import { hex, sameBytes as sameHex } from "./lib/bytes";

/**
 * One-time codes (docs/ALGORITHMS.md §9, docs/AUTH.md §2; D-021, D-075, D-082 item 4): `startOtp`
 * and `verifyOtp`. services/auth-security-service/CLAUDE.md, "Built (step 6, slice 3)".
 * - 6 digits, drawn uniformly from the Workers CSPRNG; only HMAC-SHA256(OTP_PEPPER, "<challenge
 *   id>:<code>") is stored (`otp_challenges.code_hash`), so a copy of the table cannot be tried
 *   against the million codes without the secret; 5 minutes (`otp.ttlMin`), 5 tries
 *   (`otp.maxAttempts`), 3 sends per 15 minutes per number (`otp.maxSends`, `otp.sendWindowMin`),
 *   counted under a per-number lock. A challenge is used once; a new one ends that number's open
 *   ones for the same purpose and link, so a code is never accepted twice or after its successor.
 * - A secure page names its link (`token`): the link must be live, of a purpose that takes a code,
 *   and the code's `purpose` must be the link's (api-gateway's "Owed": `startOtp`'s purpose matches
 *   the link); the code goes to the link's user's phone, read from user-service. `verifyOtp` with a
 *   token verifies only a challenge started on that link, and marks the link confirmed
 *   (`otp_verified_at`, which `resolveLink` reports and a `stepUp: "otp"` route needs).
 * - vendor-service names a phone, for `vendor_staff_phone` only (no link). Its entrypoint is not
 *   built: a new guarded entrypoint needs the owner (the caller table's row).
 * - No event may carry a one-time code (packages/contracts CLAUDE.md, "Secrets"), so the code is
 *   never put in the outbox as `message.send`: it goes to `OtpSender`, messaging-gateway's
 *   `sendOneTimeCode` over the MESSAGING_CODE binding (src/messaging-gateway.ts, D-142 item 1).
 *   Without that binding the Worker has `noOtpSender`, so `startOtp` answers UNAVAILABLE before
 *   anything is written. No method, error or log ever carries a code.
 */

/** Delivers a one-time code. Never logs or returns it. */
export interface OtpSender {
  /** False while no sender exists: `startOtp` refuses before writing anything. */
  readonly ready: boolean;
  /** `idempotencyKey`: the challenge id, unique per code (D-142 item 1). Throws unless sent. */
  send(
    message: {
      toE164: string;
      code: string;
      purpose: OtpPurposeName;
      locale: Locale;
      idempotencyKey: string;
    },
    correlationId: string,
  ): Promise<void>;
}

/**
 * messaging-gateway answered but did not send: its reason is the contract's fixed enum
 * (`OtpSendRefusal`), so it may be logged; never the code or the number.
 */
export class OtpNotSent extends Error {
  constructor(readonly reason: string) {
    super("one-time code not sent");
    this.name = "OtpNotSent";
  }
}

/** Without messaging-gateway's MESSAGING_CODE binding there is no sender (src/index.ts). */
export const noOtpSender: OtpSender = {
  ready: false,
  send: () => Promise.reject(new Error("no one-time code sender")),
};

/** Hashes a code for its challenge (keyed with OTP_PEPPER). */
export interface OtpHasher {
  hash(challengeId: string, code: string): Promise<string>;
  /**
   * The code this challenge always gives (D-251, an emailed code asked for with a key): six digits,
   * uniform, made from its id with OTP_PEPPER, so the same code can be handed over again without
   * ever being kept. Without the pepper the id says nothing about it.
   */
  codeFor(challengeId: string): Promise<string>;
}

const encoder = new TextEncoder();

export function otpHasherFrom(pepper: string | undefined): OtpHasher | undefined {
  if (pepper === undefined) return undefined;
  const key = crypto.subtle.importKey(
    "raw",
    encoder.encode(pepper),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sign = async (text: string) => crypto.subtle.sign("HMAC", await key, encoder.encode(text));
  return {
    hash: async (challengeId, code) => hex(await sign(`${challengeId}:${code}`)),
    async codeFor(challengeId) {
      for (let draw = 0; ; draw += 1) {
        // Never a text `hash` signs: those start with the id.
        const mac = await sign(`email-code:${challengeId}:${String(draw)}`);
        const code = sixDigits(new DataView(mac).getUint32(0));
        if (code !== undefined) return code;
      }
    },
  };
}

/** Six digits, uniform: a number at or above the largest multiple of 10^6 below 2^32 gives none. */
function sixDigits(value: number): string | undefined {
  const limit = 4_294_000_000; // 4294 × 10^6 ≤ 2^32
  return value < limit ? String(value % 1_000_000).padStart(6, "0") : undefined;
}

/** A code drawn from the Workers CSPRNG. */
export function newOtpCode(): string {
  for (;;) {
    const [value] = crypto.getRandomValues(new Uint32Array(1));
    const code = value === undefined ? undefined : sixDigits(value);
    if (code !== undefined) return code;
  }
}

/** The code a link's page asks for, by the link's purpose (`pin_approve`: the first-spend re-check). */
export const LINK_OTP_PURPOSE: Partial<Record<LinkPurpose, OtpPurposeName>> = {
  setup: "setup",
  pin_reset: "pin_reset",
  muse_link: "muse_link",
  privacy: "privacy",
  pin_approve: "reverify",
  unfreeze: "unfreeze",
  // The factor page's texted code (D-081 C19): a re-check of the phone, as before a spend.
  factor: "reverify",
  // A higher final price (D-166): the first-spend re-check, as on `pin_approve`. Never
  // `late_cancel`, which asks for no code (D-169 L5).
  final_price: "reverify",
};

/** Purposes whose action is refused while Frozen (§18), so their code is too. Never `unfreeze`. */
const FROZEN_REFUSES: ReadonlySet<LinkPurpose> = new Set<LinkPurpose>([
  "setup",
  "privacy",
  "pin_approve",
  "pin_reset",
  "muse_link",
  "factor",
  "final_price",
]);

export type OtpSettings = Settings["otp"];

/** Who holds a number in user-service (`getByPhone`); undefined when nobody does or it cannot say. */
export interface PhoneHolderSource {
  get(
    phoneE164: string,
    correlationId: string,
  ): Promise<{ userId: string; suspended: boolean } | undefined>;
}

export interface OtpDeps extends LinkDeps {
  pinStore: PinStore;
  /**
   * D-106: on a `setup` link, a number another account holds needs that account's PIN too. Absent
   * (user-service not bound): nobody is found, the event carries no `holderUserId`, and
   * user-service links nothing.
   */
  phoneHolders?: PhoneHolderSource | undefined;
  /** The holder's PIN check (D-106); without it, a holder's PIN answers UNAVAILABLE. */
  pinHasher?: PinHasher | undefined;
  /** Undefined without OTP_PEPPER: both methods answer UNAVAILABLE. */
  otpHasher: OtpHasher | undefined;
  otpSender: OtpSender;
  otpSettings: OtpSettings;
}

/** Who asks: a secure page through api-gateway (a link), or vendor-service (a phone). */
export type OtpCaller = "link" | "vendor";

const StartInput = z
  .strictObject({
    purpose: OtpPurpose,
    phoneE164: E164.optional(),
    token: LinkToken.optional(),
    idempotencyKey: IdempotencyKey,
  })
  .refine((input) => (input.phoneE164 === undefined) !== (input.token === undefined));
const VerifyInput = z.strictObject({
  challengeId: Uuid,
  code: OtpCode,
  token: LinkToken.optional(),
  holderPin: Pin.optional(),
});

interface StartOutput {
  challengeId: string;
  expiresAt: string;
  sendsLeft: number;
}

function hasherOf(deps: OtpDeps): OtpHasher {
  if (deps.otpHasher === undefined) throw invariant("UNAVAILABLE", "no OTP pepper configured");
  return deps.otpHasher;
}

/** A live, unused link that takes a code; LINK_INVALID or LINK_EXPIRED otherwise. */
async function codeLink(deps: OtpDeps, token: string): Promise<LinkRow & { purpose: LinkPurpose }> {
  const link = await deps.store.findLinkByTokenHash(await sha256Hex(token));
  if (link === undefined || LINK_OTP_PURPOSE[link.purpose as LinkPurpose] === undefined) {
    throw refuse("LINK_INVALID");
  }
  // A used (or voided) link takes no code: the contract has no LINK_USED here.
  if (link.usedAt !== undefined) throw refuse("LINK_INVALID");
  // A final price with no extra takes no PIN, so no code either (D-169 M1, D-170).
  if (link.purpose === "final_price" && link.amountCents === undefined) {
    throw refuse("LINK_INVALID");
  }
  if (link.expiresAt.getTime() <= deps.now()) throw refuse("LINK_EXPIRED");
  return { ...link, purpose: link.purpose as LinkPurpose };
}

function startOutput(row: OtpRow, sent: number, settings: OtpSettings): StartOutput {
  return {
    challengeId: row.id,
    expiresAt: row.expiresAt.toISOString(),
    sendsLeft: Math.max(0, settings.maxSends - sent),
  };
}

export async function startOtp(
  deps: OtpDeps,
  input: unknown,
  correlationId: string,
  caller: OtpCaller,
): Promise<StartOutput> {
  const parsed = StartInput.safeParse(input);
  if (!parsed.success) throw refuse("VALIDATION_FAILED");
  const { purpose, idempotencyKey } = parsed.data;
  // A page always names its link; vendor-service always names the phone, and only for its purpose.
  if (caller === "link" && parsed.data.token === undefined) throw refuse("VALIDATION_FAILED");
  if (
    caller === "vendor" &&
    (parsed.data.phoneE164 === undefined || purpose !== "vendor_staff_phone")
  ) {
    throw refuse("VALIDATION_FAILED");
  }
  const hasher = hasherOf(deps);
  if (!deps.otpSender.ready) throw invariant("UNAVAILABLE", "no one-time code sender");

  let phoneE164: string;
  let link: (LinkRow & { purpose: LinkPurpose }) | undefined;
  let locale: Locale = "en";
  if (parsed.data.token !== undefined) {
    link = await codeLink(deps, parsed.data.token);
    if (LINK_OTP_PURPOSE[link.purpose] !== purpose) throw refuse("LINK_INVALID");
    const profile = await deps.profiles.get(link.userId, correlationId);
    if (profile === undefined) throw invariant("UNAVAILABLE", "user profile unavailable");
    // A phone first (D-085 item 4): a code is texted, so a user with no phone gets none.
    if (profile.phoneE164 === undefined) throw refuse("FORBIDDEN");
    phoneE164 = profile.phoneE164;
    locale = profile.locale;
  } else {
    phoneE164 = parsed.data.phoneE164 ?? "";
  }

  const linkUser = link?.userId;
  const linkId = link?.id;
  const linkPurpose = link?.purpose;
  const outcome = await deps.pinStore.transaction(async (tx) => {
    await tx.lockSubject(`authsec.otp:${phoneE164}`);
    const sent = await tx.otpCountSince(phoneE164, deps.otpSettings.sendWindowMin);
    const earlier = await tx.otpByKey(phoneE164, idempotencyKey);
    if (earlier !== undefined) {
      // A retry: the same challenge, never a second code. Another request's key is refused.
      if (earlier.linkId !== linkId || earlier.purpose !== purpose) {
        throw refuse("IDEMPOTENCY_KEY_REUSED");
      }
      // A challenge that was never sent (its send failed) or is no longer live is not offered
      // again as if it were: the page asks for a new code with a new key.
      if (earlier.consumedAt !== undefined || earlier.expiresAt.getTime() <= deps.now()) {
        throw refuse("UNAVAILABLE");
      }
      return { retry: startOutput(earlier, sent, deps.otpSettings) };
    }
    if (linkUser !== undefined && linkPurpose !== undefined && FROZEN_REFUSES.has(linkPurpose)) {
      if ((await tx.activeBlocks(linkUser, ["frozen"])).length > 0) throw refuse("ACCOUNT_FROZEN");
    }
    if (sent >= deps.otpSettings.maxSends) throw refuse("OTP_SEND_LIMIT");
    await tx.otpCancelOpen(phoneE164, purpose, linkId);
    const id = uuidv7(deps.now());
    const code = newOtpCode();
    const { expiresAt } = await tx.otpInsert({
      id,
      phoneE164,
      userId: linkUser,
      linkId,
      purpose,
      codeHash: await hasher.hash(id, code),
      idempotencyKey,
      validMinutes: deps.otpSettings.ttlMin,
    });
    return { id, code, expiresAt, sent: sent + 1 };
  });
  if ("retry" in outcome) return outcome.retry;

  try {
    await deps.otpSender.send(
      { toE164: phoneE164, code: outcome.code, purpose, locale, idempotencyKey: outcome.id },
      correlationId,
    );
  } catch (error) {
    // Not sent (a refusal, `send_unknown` or no reply counts as not sent): end the challenge so
    // no code is left waiting, then fail closed. It still counts toward the send limit, so a
    // failing sender cannot be used to send without a limit. The log names the contract's reason
    // (`opted_out` is not an outage); any other failure is logged without its text.
    await deps.pinStore.transaction((tx) => tx.otpConsume(outcome.id)).catch(() => undefined);
    const why = error instanceof OtpNotSent ? `: ${error.reason}` : "";
    throw invariant("UNAVAILABLE", `one-time code not sent${why}`);
  }
  return {
    challengeId: outcome.id,
    expiresAt: outcome.expiresAt.toISOString(),
    sendsLeft: Math.max(0, deps.otpSettings.maxSends - outcome.sent),
  };
}

type Refusal = Parameters<typeof refuse>[0];

export async function verifyOtp(
  deps: OtpDeps,
  input: unknown,
  correlationId: string,
  caller: OtpCaller,
): Promise<{ verified: true }> {
  const parsed = VerifyInput.safeParse(input);
  if (!parsed.success) throw refuse("VALIDATION_FAILED");
  const { challengeId, code, token, holderPin } = parsed.data;
  if ((caller === "link") !== (token !== undefined)) throw refuse("VALIDATION_FAILED");
  const hasher = hasherOf(deps);
  const link = token === undefined ? undefined : await codeLink(deps, token);
  // D-106: who else holds the number, read before the code is checked but told only after it.
  let holder: { userId: string; suspended: boolean } | undefined;
  if (link?.purpose === "setup" && deps.phoneHolders !== undefined) {
    const phone = await deps.pinStore.transaction(
      async (tx) => (await tx.otpForUpdate(challengeId))?.phoneE164,
    );
    const found =
      phone === undefined ? undefined : await deps.phoneHolders.get(phone, correlationId);
    holder = found?.userId === link.userId ? undefined : found;
  }

  const outcome = await deps.pinStore.transaction(async (tx): Promise<Refusal | OtpRow> => {
    const row = await tx.otpForUpdate(challengeId);
    // A challenge of another link, or a link's challenge asked for without it, is not this caller's.
    if (row === undefined || row.linkId !== link?.id) return "LINK_INVALID";
    if (caller === "vendor" && row.purpose !== "vendor_staff_phone") return "LINK_INVALID";
    if (row.consumedAt !== undefined || row.expiresAt.getTime() <= deps.now()) return "OTP_EXPIRED";
    if (!sameHex(await hasher.hash(row.id, code), row.codeHash)) {
      const { spent } = await tx.otpFail(row.id, deps.otpSettings.maxAttempts);
      // The last try spends the challenge: the page asks for a new code.
      return spent ? "RATE_LIMITED" : "OTP_INCORRECT";
    }
    if (holder !== undefined) {
      const refusal = await holderPinRefusal(tx, deps, holder, holderPin, row);
      if (refusal !== undefined) return refusal;
    }
    if (!(await tx.otpConsume(row.id))) return "OTP_EXPIRED";
    if (link !== undefined && !(await tx.linkOtpVerified(link.id))) {
      // The link was used or voided meanwhile: undo the use of the code with the rest.
      throw refuse("LINK_INVALID");
    }
    if (row.purpose === "setup" && row.userId !== undefined) {
      await writeOutboxEvent(tx, deps.now, authSecurityEvents["auth.phone_verified"], {
        data: {
          userId: row.userId,
          phoneE164: row.phoneE164,
          ...(holder === undefined ? {} : { holderUserId: holder.userId }),
        },
        actor: { kind: "user", id: row.userId },
        correlationId,
        idempotencyKey: `auth.phone_verified:${row.id}`,
      });
    }
    return row;
  });
  if (typeof outcome === "string") throw refuse(outcome);
  return { verified: true };
}

/** Wrong holder PINs per number per 24 hours on this path, before it is refused for the day. */
export const HOLDER_PIN_TRIES = 5;

/**
 * D-106: a code proves the phone, not the account that holds it. Linking to that account needs its
 * PIN as well: refused (before any hash) while it is Frozen, suspended, locked or has no PIN; no
 * PIN given, or a wrong one, is PIN_INCORRECT and the code is kept for the next try. A wrong one
 * never touches the holder's own PIN lock (whoever read one texted code could lock it): this path
 * has its own cap, 5 wrong PINs per number per 24 hours (`otp_challenges.holder_pin_failures`),
 * and at the cap it is RATE_LIMITED for the day and the code spent. Undefined: the PIN is right.
 */
async function holderPinRefusal(
  tx: PinTx,
  deps: OtpDeps,
  holder: { userId: string; suspended: boolean },
  pin: string | undefined,
  challenge: OtpRow,
): Promise<Refusal | undefined> {
  if ((await tx.activeBlocks(holder.userId, ["frozen"])).length > 0) return "ACCOUNT_FROZEN";
  const row = await tx.pinForUpdate(holder.userId);
  if (holder.suspended || row === undefined) return "FORBIDDEN";
  if (row.lockedAt !== undefined) return "PIN_LOCKED";
  if (row.resetRequiredAt !== undefined) return "PIN_RESET_REQUIRED";
  if (pin === undefined) return "PIN_INCORRECT";
  if (deps.pinHasher === undefined) throw invariant("UNAVAILABLE", "no PIN pepper configured");
  const capped = async (): Promise<Refusal> => {
    await tx.otpConsume(challenge.id);
    return "RATE_LIMITED";
  };
  if ((await tx.holderPinFailures(challenge.phoneE164)) >= HOLDER_PIN_TRIES) return capped();
  if (!(await deps.pinHasher.verify(row.pinHash, row.pepperVersion, pin))) {
    const failures = await tx.holderPinFail(challenge.id, challenge.phoneE164);
    return failures >= HOLDER_PIN_TRIES ? capped() : "PIN_INCORRECT";
  }
  return undefined;
}
