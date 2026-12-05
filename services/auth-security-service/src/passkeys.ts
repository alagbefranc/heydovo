import { authSecurityMethods } from "@heydovo/contracts";
import type { BlockKind } from "@heydovo/contracts";
import { verifyAuthenticationResponse, verifyRegistrationResponse } from "@simplewebauthn/server";
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@simplewebauthn/server";
import type { z } from "zod";

import { uuidv7 } from "./lib/ids";
import { sha256Hex } from "./links";
import type { EmailStore } from "./email-store";
import type { ChallengeOwner, LiveChallenge, PasskeyStore, TicketRow } from "./passkey-store";
import { factorAdded } from "./outbox-events";
import type { FactorsNow } from "./outbox-events";
import { liveLink } from "./pins";
import type { PinDeps, ResetCheckSource, ResetPasses } from "./pins";
import { invariant, refuse } from "./refuse";
import type { AuthStore, LinkRow } from "./store";
import { base64Url } from "./lib/bytes";

/**
 * Passkeys (D-076, D-081 A3, B2, C3, C5; library D-092; D-093) on the secure pages. D-081 B2's
 * settings, all four, in both ceremonies:
 * - attestation `none` (registration asks for none, and what comes is never trusted);
 * - user verification required: in the options sent, and again in the verification;
 * - the exact origin and relying-party id of this environment's secure pages (`webauthn`), never a
 *   list or a pattern; a passkey of another relying party never counts;
 * - single-use challenges bound to their link (a check) or ticket (a registration): 32 random
 *   bytes, only their SHA-256 kept; a link keeps at most three live (`LIVE_CHALLENGES`), and only
 *   an answer that verifies uses one, so a caller looping starts or posting garbage cannot burn the
 *   person's check.
 * The check (`pin_reset`, `unfreeze`): discoverable passkeys only, so the options say nothing about
 * whether the person has one; every failed check is one FORBIDDEN. A pass answers a one-time
 * secret to that browser (D-093 readings, finding H1): `setPin` and `unfreeze` must present it, so
 * whoever else holds the texted link gets nothing from the owner's pass.
 * Registration (D-093 item 1): `setPin` on a `setup` link answers a one-time ticket to its page;
 * the ticket registers one passkey, which counts at once (a factor added at setup, D-079).
 */

/** How long a started ceremony stays live: the browser's `timeout` and the challenge's life. */
export const PASSKEY_CHECK_MINUTES = 5;
/** How long a pass may wait for its PIN. */
export const PASSKEY_PASS_MINUTES = 5;
/** How long the registration ticket lives after the PIN. */
export const REGISTRATION_TICKET_MINUTES = 5;

/** Where passkeys are checked: the secure pages' exact origin and host (docs/ENV.md). */
export interface WebAuthnConfig {
  rpId: string;
  origin: string;
}

export interface PasskeyDeps {
  store: AuthStore;
  passkeys: PasskeyStore;
  /** Undefined until the secure pages' host is configured: the passkey methods are UNAVAILABLE. */
  webauthn: WebAuthnConfig | undefined;
  now: () => number;
}

// `factor`: the counting passkey approves a change on the factor page (D-079).
const CHECK_PURPOSES = ["pin_reset", "unfreeze", "factor"] as const;
const methods = authSecurityMethods;
type StartOutput = z.input<typeof methods.startPasskeyCheck.output>;
type FinishOutput = z.input<typeof methods.finishPasskeyCheck.output>;
type StartRegistrationOutput = z.input<typeof methods.startPasskeyRegistration.output>;

/** 32 random bytes, base64url: a challenge, a pass or a ticket. */
const secret = (): string => base64Url(crypto.getRandomValues(new Uint8Array(32)));

function uuidBytes(id: string): Uint8Array {
  const hex = id.replaceAll("-", "");
  return Uint8Array.from({ length: 16 }, (_, i) => parseInt(hex.slice(i * 2, i * 2 + 2), 16));
}

function configOf(deps: Pick<PasskeyDeps, "webauthn">): WebAuthnConfig {
  if (deps.webauthn === undefined) {
    throw invariant("UNAVAILABLE", "passkeys: no relying party configured");
  }
  return deps.webauthn;
}

async function newChallenge(
  deps: PasskeyDeps,
  userId: string,
  owner: ChallengeOwner,
  ceremony: "assert" | "register",
): Promise<{ challenge: string; expiresAt: Date }> {
  const challenge = secret();
  const expiresAt = new Date(deps.now() + PASSKEY_CHECK_MINUTES * 60_000);
  await deps.passkeys.startChallenge({
    id: uuidv7(),
    userId,
    owner,
    ceremony,
    challengeHash: await sha256Hex(challenge),
    expiresAt,
  });
  return { challenge, expiresAt };
}

/** Which live challenge the browser answered, by the hash of the challenge it signed. */
function challengeMatcher(live: LiveChallenge[]) {
  let matched: LiveChallenge | undefined;
  return {
    expected: async (sent: string): Promise<boolean> => {
      const hash = await sha256Hex(sent);
      matched = live.find((row) => row.challengeHash === hash);
      return matched !== undefined;
    },
    matched: () => matched,
  };
}

export async function startPasskeyCheck(deps: PasskeyDeps, input: unknown): Promise<StartOutput> {
  const parsed = methods.startPasskeyCheck.input.safeParse(input);
  if (!parsed.success) throw refuse("VALIDATION_FAILED");
  const config = configOf(deps);
  const link = await liveLink(deps, parsed.data.token, CHECK_PURPOSES);
  // The same answer whether or not a passkey counts: no `allowCredentials` (D-093 review).
  const { challenge, expiresAt } = await newChallenge(
    deps,
    link.userId,
    { linkId: link.id },
    "assert",
  );
  const output = methods.startPasskeyCheck.output.safeParse({
    options: {
      challenge,
      timeout: PASSKEY_CHECK_MINUTES * 60_000,
      rpId: config.rpId,
      userVerification: "required",
    },
    expiresAt: expiresAt.toISOString(),
  });
  if (!output.success) throw invariant("UNAVAILABLE", "passkeys: options break the contract");
  return output.data;
}

export async function finishPasskeyCheck(deps: PasskeyDeps, input: unknown): Promise<FinishOutput> {
  const parsed = methods.finishPasskeyCheck.input.safeParse(input);
  if (!parsed.success) throw refuse("VALIDATION_FAILED");
  const config = configOf(deps);
  const link = await liveLink(deps, parsed.data.token, CHECK_PURPOSES);
  const response = parsed.data.response;
  // Nothing is used until an assertion verifies: a failure leaves every live challenge live.
  const live = (await deps.passkeys.liveChallenges({ linkId: link.id }, "assert")).filter(
    (row) => row.userId === link.userId,
  );
  const passkey = (await deps.passkeys.countingPasskeys(link.userId, config.rpId)).find(
    (key) => key.credentialId === response.id,
  );
  // No passkey, someone else's and a wrong one are the same answer (no oracle, D-093 review).
  if (live.length === 0 || passkey === undefined || response.rawId !== response.id) {
    throw refuse("FORBIDDEN");
  }
  const matcher = challengeMatcher(live);
  let newCounter: number;
  try {
    const result = await verifyAuthenticationResponse({
      response: response as AuthenticationResponseJSON,
      expectedChallenge: matcher.expected,
      expectedOrigin: config.origin,
      expectedRPID: config.rpId,
      expectedType: "webauthn.get",
      requireUserVerification: true,
      // The sign count is compared below, once the signature is known to be the passkey's: the
      // library would throw on a regression before we could tell it from a forgery.
      credential: {
        id: passkey.credentialId,
        publicKey: passkey.publicKey as Uint8Array<ArrayBuffer>,
        counter: 0,
      },
    });
    if (!result.verified || !result.authenticationInfo.userVerified) throw refuse("FORBIDDEN");
    newCounter = result.authenticationInfo.newCounter;
  } catch {
    // Every way an assertion can be wrong is the same answer; the library's message is never
    // passed on or logged.
    throw refuse("FORBIDDEN");
  }
  const challenge = matcher.matched();
  if (challenge === undefined) throw refuse("FORBIDDEN");
  const pass = secret();
  const passExpiresAt = new Date(deps.now() + PASSKEY_PASS_MINUTES * 60_000);
  // The sign count is compared in the store, after the challenge is claimed (D-093 review L-c):
  // a second post of the same valid assertion loses the claim and flags nothing; a count that
  // went back (a cloned authenticator) flags the passkey and refuses.
  const recorded = await deps.passkeys.recordPass({
    challengeId: challenge.id,
    passkeyId: passkey.id,
    newSignCount: newCounter,
    passHash: await sha256Hex(pass),
    passExpiresAt,
  });
  if (recorded !== "passed") throw refuse("FORBIDDEN");
  return { passkeyPass: pass, expiresAt: passExpiresAt.toISOString() };
}

/**
 * The reset's second factor (D-076, D-081 C3; D-093; D-094): with a passkey that decides, only the
 * pass this browser got from a check on this `pin_reset` link with a passkey that still counts
 * (an email pass is never a stand-in: no downgrade); without one, the pass of an emailed code on
 * this link, with the texted code verified on the link too, while that email still counts. Read
 * first (`factorPassed`), used once when the PIN is set (`useFactor`). Without a relying party:
 * UNAVAILABLE, never "no" (D-093 review L-b). Without either factor nothing passes (support,
 * D-076). SIM change from `base`.
 */
export function withPasskeyFactor(
  base: ResetCheckSource,
  passkeys: PasskeyStore,
  webauthn: WebAuthnConfig | undefined,
  emails?: EmailStore,
): ResetCheckSource {
  const check = async (link: LinkRow, passes: ResetPasses, use: boolean): Promise<boolean> => {
    if (webauthn === undefined) {
      throw invariant("UNAVAILABLE", "passkeys: no relying party configured");
    }
    const decides = await passkeyDecides({ passkeys, webauthn }, link.userId);
    if (decides.counting || decides.flagged) {
      if (passes.passkeyPass === undefined) return false;
      const key = {
        linkId: link.id,
        userId: link.userId,
        passHash: await sha256Hex(passes.passkeyPass),
        rpId: webauthn.rpId,
      };
      return use ? passkeys.usePass(key) : passkeys.passValid(key);
    }
    // The emailed code: the texted code too (D-081 C3).
    if (emails === undefined || passes.emailPass === undefined) return false;
    if (link.otpVerifiedAt === undefined) return false;
    const key = {
      linkId: link.id,
      userId: link.userId,
      passHash: await sha256Hex(passes.emailPass),
    };
    return use ? emails.usePass(key) : emails.passValid(key);
  };
  return {
    factorPassed: (link, passes) => check(link, passes, false),
    useFactor: (link, passes) => check(link, passes, true),
    simChange: (userId) => base.simChange(userId),
  };
}

/**
 * Whether a passkey decides this person's unfreezing (an `unfreeze` link needs no texted code
 * then): one that counts, or one flagged for a sign count that went back, which still decides so
 * nobody downgrades to the code (D-093 review L-a). Without a relying party: UNAVAILABLE, never
 * "no", so a lost setting never sends everyone to the code path (L-b).
 */
export async function passkeyDecides(
  deps: Pick<PasskeyDeps, "passkeys" | "webauthn">,
  userId: string,
): Promise<{ counting: boolean; flagged: boolean }> {
  const rpId = configOf(deps).rpId;
  const [counting, flagged] = await Promise.all([
    deps.passkeys.countingPasskeys(userId, rpId),
    deps.passkeys.hasFlagged(userId, rpId),
  ]);
  return { counting: counting.length > 0, flagged };
}

export async function hasCountingPasskey(
  deps: Pick<PasskeyDeps, "passkeys" | "webauthn">,
  userId: string,
): Promise<boolean> {
  const decides = await passkeyDecides(deps, userId);
  return decides.counting || decides.flagged;
}

/**
 * Whether a passkey (or a flagged one) or a confirmed email counts now, and the confirmed address
 * an alert about a change goes to. UNAVAILABLE without the email store, never "nothing counts".
 */
export async function factorsNow(
  deps: Pick<PasskeyDeps, "passkeys" | "webauthn"> & { emails?: EmailStore | undefined },
  userId: string,
): Promise<FactorsNow> {
  if (deps.emails === undefined) throw invariant("UNAVAILABLE", "factors: no email store");
  const [passkey, email] = await Promise.all([
    hasCountingPasskey(deps, userId),
    deps.emails.countingEmail(userId),
  ]);
  return {
    counted: passkey || email !== undefined,
    address:
      email === undefined
        ? undefined
        : { addressHash: email.addressHash, keyVersion: email.keyVersion },
  };
}

export const anyFactorCounts = async (...args: Parameters<typeof factorsNow>): Promise<boolean> =>
  (await factorsNow(...args)).counted;

/**
 * `unfreeze` (D-093 item 2, D-082 3.10, D-081 C5, D-094): with a passkey that counts, the pass from
 * a check on that link (the texted code is no substitute: no downgrade); without one but with a
 * confirmed email that counts, the texted code and the pass of an emailed code on that link (the
 * code alone would be a downgrade); with neither, the texted code. Checked before any hash; the
 * pass is used once the PIN is about to be checked.
 */
export async function unfreezeFactor(
  deps: Pick<PasskeyDeps, "passkeys" | "webauthn"> & { emails?: EmailStore },
  link: LinkRow,
  passes: ResetPasses,
): Promise<{ use: () => Promise<boolean> }> {
  const decides = await passkeyDecides(deps, link.userId);
  // A passkey flagged as cloned: never a downgrade to link + code + PIN; staff lift it, as a
  // staff-only freeze (a reading of D-081 C5 "never a downgrade", D-093 review L-a).
  if (decides.flagged) throw refuse("BLOCK_NOT_LIFTABLE");
  if (!decides.counting) {
    if (link.otpVerifiedAt === undefined) throw refuse("OTP_REQUIRED");
    const emails = deps.emails;
    // Without the email store nothing says an email counts: the stricter answer is not
    // available, so refuse rather than fall back to the code alone (fail closed).
    if (emails === undefined) throw invariant("UNAVAILABLE", "email codes: no store");
    if ((await emails.countingEmail(link.userId)) === undefined) {
      return { use: () => Promise.resolve(true) };
    }
    if (passes.emailPass === undefined) throw refuse("FORBIDDEN");
    const use = {
      linkId: link.id,
      userId: link.userId,
      passHash: await sha256Hex(passes.emailPass),
    };
    if (!(await emails.passValid(use))) throw refuse("FORBIDDEN");
    return { use: () => emails.usePass(use) };
  }
  const rpId = deps.webauthn?.rpId;
  if (passes.passkeyPass === undefined || rpId === undefined) throw refuse("FORBIDDEN");
  const use = {
    linkId: link.id,
    userId: link.userId,
    passHash: await sha256Hex(passes.passkeyPass),
    rpId,
  };
  if (!(await deps.passkeys.passValid(use))) throw refuse("FORBIDDEN");
  return { use: () => deps.passkeys.usePass(use) };
}

/**
 * The registration ticket `setPin` answers on a `setup` link (D-093 item 1): 32 random bytes,
 * only the hash kept, 5 minutes. None without a configured relying party.
 */
export async function issueRegistrationTicket(
  deps: Pick<PasskeyDeps, "passkeys" | "webauthn" | "now"> & { emails?: EmailStore | undefined },
  userId: string,
  setupLinkId: string,
  options: { resumed?: boolean | undefined; limited?: boolean | undefined } = {},
): Promise<{ registrationTicket: string; registrationExpiresAt: string } | undefined> {
  if (deps.webauthn === undefined) return undefined;
  // A resumed setup (D-147, "email only, with wait"): while a factor already counts, the ticket
  // registers no passkey and its email waits 72 hours with its event, as from the factor page.
  // With none counting yet, a resume is a first setup.
  const emailOnly = options.resumed === true && (await factorsNow(deps, userId)).counted;
  // The 3-per-7-days limit after a cancel (D-081 C16) refuses an email-only ticket too.
  if (emailOnly && options.limited === true) return undefined;
  const ticket = secret();
  const expiresAt = new Date(deps.now() + REGISTRATION_TICKET_MINUTES * 60_000);
  await deps.passkeys.issueTicket({
    id: uuidv7(),
    userId,
    setupLinkId,
    tokenHash: await sha256Hex(ticket),
    expiresAt,
    ...(emailOnly ? { emailOnly } : {}),
  });
  return { registrationTicket: ticket, registrationExpiresAt: expiresAt.toISOString() };
}

/** A live ticket: unknown is LINK_INVALID, used LINK_USED, past its time LINK_EXPIRED. */
export async function liveTicket(
  deps: Pick<PasskeyDeps, "passkeys" | "now">,
  token: string,
): Promise<TicketRow> {
  const ticket = await deps.passkeys.findTicketByHash(await sha256Hex(token));
  if (ticket === undefined) throw refuse("LINK_INVALID");
  if (ticket.usedAt !== undefined) throw refuse("LINK_USED");
  if (ticket.expiresAt.getTime() <= deps.now()) throw refuse("LINK_EXPIRED");
  return ticket;
}

/** While any of these is active, no passkey is registered (D-079: no factor while Frozen). */
export const REGISTRATION_HELD: readonly BlockKind[] = [
  "frozen",
  "locked",
  "reset_required",
  "sim_change",
  "inactive_reset",
];

// `emails`: whether a factor already counts, for the event of a factor added later.
export type RegistrationDeps = PasskeyDeps &
  Pick<PinDeps, "pinStore"> & { emails?: EmailStore | undefined };

/**
 * FORBIDDEN while Frozen or blocked, as `setPin` answers (D-093 review M-b), or reset-required,
 * which is the PIN's own column (`reset_required_at`), not a block row.
 */
export async function refuseIfHeld(
  deps: Pick<RegistrationDeps, "pinStore">,
  userId: string,
): Promise<void> {
  // Plain reads (no row lock, no write transaction): a page that acts re-checks under its own lock.
  const blocks = await deps.pinStore.transaction(
    (tx) => tx.activeBlocks(userId, REGISTRATION_HELD),
    "read",
  );
  const pin = await deps.pinStore.findPin(userId);
  if (blocks.length > 0 || pin?.resetRequiredAt !== undefined) throw refuse("FORBIDDEN");
}

export async function startPasskeyRegistration(
  deps: RegistrationDeps,
  input: unknown,
): Promise<StartRegistrationOutput> {
  const parsed = methods.startPasskeyRegistration.input.safeParse(input);
  if (!parsed.success) throw refuse("VALIDATION_FAILED");
  const config = configOf(deps);
  const ticket = await liveTicket(deps, parsed.data.token);
  // A resumed setup's ticket while a factor counts registers no passkey (D-147).
  if (ticket.emailOnly) throw refuse("FORBIDDEN");
  await refuseIfHeld(deps, ticket.userId);
  const { challenge, expiresAt } = await newChallenge(
    deps,
    ticket.userId,
    { ticketId: ticket.id },
    "register",
  );
  // The user handle is the person's random id as bytes: opaque, never a name, phone or email.
  const handle = base64Url(uuidBytes(ticket.userId));
  const output = methods.startPasskeyRegistration.output.safeParse({
    options: {
      challenge,
      timeout: PASSKEY_CHECK_MINUTES * 60_000,
      rp: { id: config.rpId, name: "Hey Dovo" },
      user: { id: handle, name: handle, displayName: "Hey Dovo" },
      pubKeyCredParams: [
        { type: "public-key", alg: -7 },
        { type: "public-key", alg: -257 },
      ],
      attestation: "none",
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
    },
    expiresAt: expiresAt.toISOString(),
  });
  if (!output.success) throw invariant("UNAVAILABLE", "passkeys: options break the contract");
  return output.data;
}

export async function finishPasskeyRegistration(
  deps: RegistrationDeps,
  input: unknown,
  correlationId: string,
): Promise<{ ok: true }> {
  const parsed = methods.finishPasskeyRegistration.input.safeParse(input);
  if (!parsed.success) throw refuse("VALIDATION_FAILED");
  const config = configOf(deps);
  const ticket = await liveTicket(deps, parsed.data.token);
  if (ticket.emailOnly) throw refuse("FORBIDDEN");
  // A freeze in between voids the ticket in its own transaction, so `register` then finds it used.
  await refuseIfHeld(deps, ticket.userId);
  const response = parsed.data.response;
  const live = (await deps.passkeys.liveChallenges({ ticketId: ticket.id }, "register")).filter(
    (row) => row.userId === ticket.userId,
  );
  if (live.length === 0 || response.rawId !== response.id) throw refuse("FORBIDDEN");
  const matcher = challengeMatcher(live);
  let credential: { id: string; publicKey: Uint8Array; counter: number };
  try {
    const result = await verifyRegistrationResponse({
      response: response as RegistrationResponseJSON,
      expectedChallenge: matcher.expected,
      expectedOrigin: config.origin,
      expectedRPID: config.rpId,
      expectedType: "webauthn.create",
      requireUserPresence: true,
      requireUserVerification: true,
      supportedAlgorithmIDs: [-7, -257],
    });
    if (!result.verified || !result.registrationInfo.userVerified) throw refuse("FORBIDDEN");
    credential = result.registrationInfo.credential;
  } catch {
    throw refuse("FORBIDDEN");
  }
  const challenge = matcher.matched();
  if (challenge === undefined || credential.id !== response.id) throw refuse("FORBIDDEN");
  const id = uuidv7();
  // From the factor page it waits; the event is the cancel text, or the undo text and the email
  // to the confirmed address when a factor already counted (a change, D-079).
  const event = ticket.waits
    ? factorAdded(
        deps.now,
        ticket.userId,
        "passkey",
        id,
        correlationId,
        await factorsNow(deps, ticket.userId),
      )
    : undefined;
  const outcome = await deps.passkeys.register(
    ticket.id,
    challenge.id,
    {
      id,
      userId: ticket.userId,
      credentialId: credential.id,
      publicKey: credential.publicKey,
      signCount: credential.counter,
      rpId: config.rpId,
      transports: [...new Set(response.response.transports ?? [])],
    },
    event,
  );
  if (outcome === "used") throw refuse("LINK_USED");
  if (outcome === "duplicate") throw refuse("FORBIDDEN");
  return { ok: true };
}

/** What `resolveLink` reads about passkeys (src/links.ts `PasskeyLinkSource`). */
export function passkeyLinkSource(deps: Pick<PasskeyDeps, "passkeys" | "webauthn">): {
  findTicketByHash: PasskeyStore["findTicketByHash"];
  hasCountingPasskey: (userId: string) => Promise<boolean>;
} {
  return {
    findTicketByHash: (tokenHash) => deps.passkeys.findTicketByHash(tokenHash),
    hasCountingPasskey: (userId) => hasCountingPasskey(deps, userId),
  };
}
