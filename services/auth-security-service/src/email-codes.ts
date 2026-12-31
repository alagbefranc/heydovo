import { authSecurityMethods } from "@heydovo/contracts";
import type { Locale } from "@heydovo/contracts";

import type { EmailStore } from "./email-store";
import { EMAIL_CODE_LOCK_HOURS, EMAIL_CODE_LOCK_WRONG } from "./email-store";
import { uuidv7 } from "./lib/ids";
import type { Logger } from "./lib/logger";
import { sha256Hex } from "./links";
import { newOtpCode } from "./otp";
import type { OtpHasher } from "./otp";
import { passkeyDecides } from "./passkeys";
import type { PasskeyDeps } from "./passkeys";
import { liveLink } from "./pins";
import { invariant, refuse } from "./refuse";
import type { UserProfileSource } from "./sources";
import type { AuthStore, LinkRow } from "./store";
import { dropAddresses } from "./user-service";
import type { EmailAddressSink } from "./user-service";
import { base64Url, sameBytes as sameHex } from "./lib/bytes";

/**
 * The emailed code (D-076, D-081 C3, C5, C8, D-082 3.6, D-094 items 1, 2 and 4) on the `pin_reset`
 * and `unfreeze` pages, for a person with no passkey:
 * - the code is made here (6 digits, uniform), kept only as HMAC(OTP_PEPPER, `<id>:<code>`), and
 *   sent once through notification-service's private method (`sendSecurityCode`) with the keyed
 *   hash of the confirmed address: notification-service sends only to an address whose hash
 *   matches (D-094 item 1). Never in an event, a queue or a log;
 * - 10 minutes, 5 tries, 3 sends per person per 15 minutes, separate from the texted code's
 *   constants (D-082 3.6); 10 wrong codes within 24 hours, across challenges, lock it for 24 hours
 *   (D-094 item 2); the passkey and support still work;
 * - no oracle: `startEmailCode` answers the same whether or not the person has a confirmed email
 *   (nothing is sent then), and every code that does not pass is one OTP_INCORRECT;
 * - never a downgrade from a passkey (D-081): with a passkey that counts (or one flagged), no code
 *   is sent and none passes;
 * - a right code answers a one-time pass to that browser (32 random bytes, only the hash kept, 5
 *   minutes, used once), the D-093 H1 lesson: holding the link is never enough;
 * - the email lookup and the send run after the answer, and a failed send leaves the code live, so
 *   neither the time nor a later answer tells whether an email exists (review item 4);
 * - one code per tap (D-241 item 31 (d), D-251): a page may name each tap (`idempotencyKey`). The
 *   same key on the same link, while the link has a live code, answers that code's `expiresAt` and
 *   makes and counts nothing. Its email goes out again only if it was never handed over to
 *   notification-service, always the same code under the same key there (one email at most). It is
 *   tried `EMAIL_CODE_HANDOVERS` times at most, spaced from the code's start (at once, from 15
 *   seconds, from 30), so taps at once cannot use the tries up while the first is on its way. That is
 *   looked up after the answer, like the send, so a repeat tells no more than the first tap did.
 *   Once no code is live on the link, the tap is a new one, within every limit: never a refusal, so
 *   the person always goes on. Without a key every tap sends, as before.
 * Fails closed: without the sender, the code pepper or the relying party (which says whether a
 * passkey decides), UNAVAILABLE.
 */

export const EMAIL_CODE_MINUTES = 10;
export const EMAIL_CODE_TRIES = 5;
export const EMAIL_CODE_MAX_SENDS = 3;
export const EMAIL_CODE_SEND_WINDOW_MINUTES = 15;
export const EMAIL_PASS_MINUTES = 5;
/** How many times one code is taken to notification-service: the first tap's and two repeats'. */
export const EMAIL_CODE_HANDOVERS = 3;
/** The second not before this long after the code's start, the third not before twice this. */
export const EMAIL_CODE_HANDOVER_GAP_SECONDS = 15;
export { EMAIL_CODE_LOCK_HOURS, EMAIL_CODE_LOCK_WRONG };

// `factor`: a counting email approves a change on the factor page (D-096 item 4).
const PURPOSES = ["pin_reset", "unfreeze", "factor"] as const;

/** What notification-service's private method receives (packages/contracts `sendSecurityCode`). */
export interface EmailCodeMessage {
  userId: string;
  addressHash: string;
  addressKeyVersion: number;
  purpose: (typeof PURPOSES)[number];
  code: string;
  expiresAt: string;
  locale: Locale;
  idempotencyKey: string;
}

/** Sends an emailed code. Throws when it was not sent; never logs or returns the code. */
export interface EmailCodeSender {
  send(message: EmailCodeMessage, correlationId: string): Promise<void>;
}

export interface EmailCodeDeps extends Pick<PasskeyDeps, "passkeys" | "webauthn"> {
  store: AuthStore;
  emails: EmailStore;
  emailAddresses?: EmailAddressSink | undefined;
  /** Undefined until notification-service is bound: UNAVAILABLE. */
  emailSender: EmailCodeSender | undefined;
  otpHasher: OtpHasher | undefined;
  profiles: UserProfileSource;
  now: () => number;
  logger: (correlationId: string) => Logger;
}

const methods = authSecurityMethods;

function hasherOf(deps: Pick<EmailCodeDeps, "otpHasher">): OtpHasher {
  if (deps.otpHasher === undefined) throw invariant("UNAVAILABLE", "email codes: no OTP_PEPPER");
  return deps.otpHasher;
}

/** The person's email that may pass now: one that counts, and no passkey that decides. */
async function eligibleEmail(deps: EmailCodeDeps, userId: string) {
  const [email, decides] = await Promise.all([
    deps.emails.countingEmail(userId),
    passkeyDecides(deps, userId),
  ]);
  return decides.counting || decides.flagged ? undefined : email;
}

export async function startEmailCode(
  deps: EmailCodeDeps,
  input: unknown,
  correlationId: string,
  defer: Defer,
): Promise<{ expiresAt: string }> {
  const parsed = methods.startEmailCode.input.safeParse(input);
  if (!parsed.success) throw refuse("VALIDATION_FAILED");
  if (deps.emailSender === undefined) throw invariant("UNAVAILABLE", "email codes: no sender");
  const hasher = hasherOf(deps);
  if (deps.webauthn === undefined) throw invariant("UNAVAILABLE", "email codes: no relying party");
  const link = await liveLink(deps, parsed.data.token, PURPOSES);
  if (await deps.emails.locked(link.userId)) throw refuse("RATE_LIMITED");

  const key = parsed.data.idempotencyKey;
  const id = uuidv7();
  // With a key the code can be made again from its id, should its email have to go out again.
  const code = key === undefined ? newOtpCode() : await hasher.codeFor(id);
  const expiresAt = new Date(deps.now() + EMAIL_CODE_MINUTES * 60_000);
  // Started (and counted) whether or not anything is sent: the answer and the limit are the same
  // for every person (no oracle).
  const started = await deps.emails.startChallenge(
    {
      id,
      userId: link.userId,
      linkId: link.id,
      codeHash: await hasher.hash(id, code),
      expiresAt,
      idempotencyKey: key,
    },
    EMAIL_CODE_MAX_SENDS,
    new Date(deps.now() - EMAIL_CODE_SEND_WINDOW_MINUTES * 60_000),
  );
  if (started === "limit") throw refuse("OTP_SEND_LIMIT");
  if (key !== undefined) {
    const live = started === "started" ? { id, expiresAt } : started;
    // The same work after a first tap and a repeat, whatever became of the email.
    defer(handOver(deps, hasher, link, live.id, correlationId));
    return { expiresAt: live.expiresAt.toISOString() };
  }

  // The lookup and the send run after the answer (`waitUntil`), so start answers in the same time
  // whether or not the person has an email (no timing oracle, review item 4).
  defer(deliver(deps, link, { id, code, expiresAt }, correlationId));
  return { expiresAt: expiresAt.toISOString() };
}

/**
 * Hands work to run after the answer (the entrypoint's `ctx.waitUntil`). The work never rejects.
 */
export type Defer = (work: Promise<void>) => void;

/**
 * The lookup and the send, after the answer. Never rejects. A failure leaves the challenge live:
 * its code was never delivered, so nobody can pass it, and ending it would let a later finish tell
 * a failed send (OTP_EXPIRED) from no email (OTP_INCORRECT). If the send's answer is lost after it
 * was delivered, the code stays live too; the idempotency key stops a double send. Logged without
 * the code, the address hash or the person.
 */
async function deliver(
  deps: EmailCodeDeps,
  link: Pick<LinkRow, "userId" | "purpose">,
  challenge: { id: string; code: string; expiresAt: Date },
  correlationId: string,
): Promise<void> {
  try {
    await send(deps, link, { ...challenge, senderKey: challenge.id }, correlationId);
  } catch (error) {
    deps.logger(correlationId).error("email_code_send_failed", { error: nameOf(error) });
  }
}

/**
 * The same for a code asked for with a key (D-251), by its first tap and by every repeat. The code
 * is taken first, in one statement that counts it: a code handed over already, ended, expired, taken
 * `EMAIL_CODE_HANDOVERS` times or taken too short a while ago is left alone. notification-service
 * sends once per key, so two of these at once, or one after an answer that was lost, are one email.
 * Its key is a hash of the challenge's id, never the id: it keeps the key in its own log, and the id
 * with OTP_PEPPER is the code. Never rejects.
 */
async function handOver(
  deps: EmailCodeDeps,
  hasher: OtpHasher,
  link: Pick<LinkRow, "id" | "userId" | "purpose">,
  id: string,
  correlationId: string,
): Promise<void> {
  const log = deps.logger(correlationId);
  let repeat = false;
  let sent = false;
  try {
    const claim = await deps.emails.claimHandover(
      id,
      EMAIL_CODE_HANDOVERS,
      EMAIL_CODE_HANDOVER_GAP_SECONDS,
    );
    if (claim === undefined) return;
    repeat = claim.handovers > 1;
    const code = await hasher.codeFor(id);
    // OTP_PEPPER changed since: this code could never pass, so it is not sent.
    if (!sameHex(await hasher.hash(id, code), claim.codeHash)) throw new Error("code not ours");
    sent = await send(
      deps,
      link,
      { senderKey: await sha256Hex(id), code, expiresAt: claim.expiresAt },
      correlationId,
      // Used, replaced, voided or expired since it was taken: it can never pass, so it is not sent.
      async () => (await deps.emails.liveChallenge(link.id))?.id === id,
    );
    if (sent) await deps.emails.markHandedOver(id);
  } catch (error) {
    // Sent, but not recorded: a repeat asks again under the same key, and nothing more goes out.
    if (sent) log.warn("email_code_handover_unrecorded", { error: nameOf(error) });
    // A repeat while the first is still on its way is refused by notification-service: a warning.
    else log[repeat ? "warn" : "error"]("email_code_send_failed", { error: nameOf(error) });
  }
}

const nameOf = (error: unknown): string => (error instanceof Error ? error.name : "unknown");

/**
 * Whether an email went out: false when nobody's counts, a passkey decides, or the code is no longer
 * live (`stillLive`, asked last, for a code with a key).
 */
async function send(
  deps: EmailCodeDeps,
  link: Pick<LinkRow, "userId" | "purpose">,
  challenge: { senderKey: string; code: string; expiresAt: Date },
  correlationId: string,
  stillLive?: () => Promise<boolean>,
): Promise<boolean> {
  const sender = deps.emailSender;
  if (sender === undefined) return false;
  // shortcut: no scheduled job; a replaced address (or a failed earlier drop) is dropped in
  // user-service, then here, at the person's next emailed code (D-100 item 2).
  await dropAddresses(
    deps.emailAddresses,
    deps.emails,
    deps.logger(correlationId),
    link.userId,
    await deps.emails.droppable(link.userId),
    correlationId,
  );
  const email = await eligibleEmail(deps, link.userId);
  if (email === undefined) return false;
  const profile = await deps.profiles.get(link.userId, correlationId);
  if (stillLive !== undefined && !(await stillLive())) return false;
  await sender.send(
    {
      userId: link.userId,
      addressHash: email.addressHash,
      addressKeyVersion: email.keyVersion,
      purpose: link.purpose as EmailCodeMessage["purpose"],
      code: challenge.code,
      expiresAt: challenge.expiresAt.toISOString(),
      locale: profile?.locale ?? "en",
      idempotencyKey: `email-code:${challenge.senderKey}`,
    },
    correlationId,
  );
  return true;
}

export async function finishEmailCode(
  deps: EmailCodeDeps,
  input: unknown,
): Promise<{ emailPass: string; expiresAt: string }> {
  const parsed = methods.finishEmailCode.input.safeParse(input);
  if (!parsed.success) throw refuse("VALIDATION_FAILED");
  const hasher = hasherOf(deps);
  if (deps.webauthn === undefined) throw invariant("UNAVAILABLE", "email codes: no relying party");
  const link = await liveLink(deps, parsed.data.token, PURPOSES);
  // Locked before anything is compared: the right code does not pass either.
  if (await deps.emails.locked(link.userId)) throw refuse("RATE_LIMITED");
  const challenge = await deps.emails.liveChallenge(link.id);
  if (challenge?.userId !== link.userId) throw refuse("OTP_EXPIRED");

  const email = await eligibleEmail(deps, link.userId);
  const right = sameHex(await hasher.hash(challenge.id, parsed.data.code), challenge.codeHash);
  if (!right || email === undefined) {
    const wrong = await deps.emails.recordWrong(challenge.id, link.userId, EMAIL_CODE_TRIES);
    if (wrong === undefined) throw refuse("OTP_EXPIRED");
    if (wrong === "locked") throw refuse("RATE_LIMITED");
    throw refuse("OTP_INCORRECT");
  }
  const pass = base64Url(crypto.getRandomValues(new Uint8Array(32)));
  const passExpiresAt = new Date(deps.now() + EMAIL_PASS_MINUTES * 60_000);
  const recorded = await deps.emails.recordPass({
    challengeId: challenge.id,
    userId: link.userId,
    emailFactorId: email.id,
    passHash: await sha256Hex(pass),
    passExpiresAt,
    maxAttempts: EMAIL_CODE_TRIES,
  });
  if (recorded === "locked") throw refuse("RATE_LIMITED");
  if (recorded === "ended") throw refuse("OTP_EXPIRED");
  return { emailPass: pass, expiresAt: passExpiresAt.toISOString() };
}

/** The pass as the stores check it: bound to its link and person. */
export async function emailPassUse(
  link: Pick<LinkRow, "id" | "userId">,
  pass: string,
): Promise<{ linkId: string; userId: string; passHash: string }> {
  return { linkId: link.id, userId: link.userId, passHash: await sha256Hex(pass) };
}
