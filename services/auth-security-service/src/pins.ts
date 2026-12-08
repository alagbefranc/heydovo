import {
  authSecurityEvents,
  authSecurityMethods,
  PositiveCents,
  RefType,
  SummaryHash,
  Uuid,
} from "@heydovo/contracts";
import type { BlockKind, EventDef, Settings } from "@heydovo/contracts";
import { buildEnvelope } from "@heydovo/sdk";
import { z } from "zod";

import { ALLOWANCE_KINDS, allowanceOf, capWindow, lastPinActivity } from "./allowance";
import type { Allowance } from "./allowance";
import { INACTIVE_DAYS, liveOtpVerifiedAt, otpRequiredFor, sha256Hex } from "./links";
import type { LinkDeps } from "./links";
import type { PinHasher } from "./pin-hash";
import { isWeakPin } from "./pin-rules";
import type { PinRow, PinStore, PinTx, UsedLink } from "./pin-store";
import { invariant, refuse } from "./refuse";
import type { LinkRow } from "./store";
import { base64Url, sameBytes as sameDigits } from "./lib/bytes";

/**
 * The PIN (docs/ALGORITHMS.md §7, §8; docs/AUTH.md §2; D-004, D-005, D-074, D-079, D-082): `setPin`
 * and `verifyPin` (secure-page routes on SecurePagesApi), `redeemApproval` (the wallet's) and
 * `getSpendAllowance` (order-booking's). services/auth-security-service/CLAUDE.md, "Built (step 6,
 * slice 2)".
 *
 * Order of work in `verifyPin`, so that no CPU is spent on argon2 for a PIN that cannot succeed
 * (D-082 item 2): the pepper is configured; the link is live and of the route's purpose; a
 * `final_price` link has an extra (D-169 M1, else INVALID_TRANSITION); a `pin_approve` or
 * `final_price` call names a card (D-156, owner amendment 2026-12-07); the one-time code is done
 * when needed; then, in one transaction with the PIN row locked (so tries for
 * one person take turns and five wrong tries are five), LOCKED, RESET_REQUIRED, the blocks and the
 * post-reset cap are checked; only then is the PIN hashed and compared (the reference
 * `argon2_verify`, constant time). A wrong PIN counts toward the lock (5 in a row, `pin.locked`);
 * a right one uses the link once, records a one-time approval bound to the link's ref, amount and
 * summary hash (128 random bits, 10 minutes, only its SHA-256 kept), re-hashes with the newest
 * pepper when the stored version is older, and writes `pin.verified` to the outbox in the same
 * transaction.
 *
 * Events go to `authsec.outbox` in the same transaction as the change (packages/sdk outbox);
 * src/publisher.ts sends them to each consumer's private lane (`-from-auth-security`) after the
 * write and on the minute's cron, and deletes each row once sent.
 */

/** 5 consecutive failures lock the PIN (§7). */
export const MAX_PIN_TRIES = 5;
/** A one-time approval lives 10 minutes (§8). */
export const APPROVAL_MINUTES = 10;
/** A Dovo Point takes 100 cents off the card amount (D-156, D-102). */
export const POINT_CENTS = 100;

export type PinSettings = Pick<
  Settings,
  "pinResetCooldownCents" | "pinResetCooldownHours" | "simChangeHoldHours"
>;

/**
 * What a PIN reset needs that is not built yet (D-076, D-079, D-081): the second factor (a passkey,
 * or the emailed code with the texted code) and the SIM-change lookup through messaging-gateway
 * (`lookupNumber`, step 8). `noResetChecks` is the deployed stand-in: no factor ever passes, so a
 * `pin_reset` link cannot set a PIN (never on texts alone, D-076).
 */
/** The one-time passes the page presents: from a passkey check or an emailed code (D-093, D-094). */
export interface ResetPasses {
  passkeyPass?: string | undefined;
  emailPass?: string | undefined;
}

export interface ResetCheckSource {
  /**
   * The link's second factor passed, bound to this link and the browser holding the pass: a
   * passkey, or the emailed code together with the texted one-time code (D-081 C3).
   */
  factorPassed(link: LinkRow, passes: ResetPasses): Promise<boolean>;
  /** Uses the factor's pass once (D-093), when the PIN is about to be set. */
  useFactor(link: LinkRow, passes: ResetPasses): Promise<boolean>;
  simChange(userId: string): Promise<"changed" | "clean" | "unavailable">;
}

export const noResetChecks: ResetCheckSource = {
  factorPassed: () => Promise.resolve(false),
  useFactor: () => Promise.resolve(false),
  simChange: () => Promise.resolve("unavailable"),
};

export interface PinDeps extends LinkDeps {
  pinStore: PinStore;
  /** Undefined when no pepper is configured: every PIN method that hashes answers UNAVAILABLE. */
  pinHasher: PinHasher | undefined;
  resetChecks: ResetCheckSource;
  pinSettings: PinSettings;
  /**
   * The passkey registration ticket a `setup` link's page gets with its PIN (D-093 item 1;
   * src/passkeys.ts `issueRegistrationTicket`). Undefined, or answering undefined: no ticket.
   */
  registrationTickets?: (
    userId: string,
    setupLinkId: string,
    /**
     * A resumed setup (D-147): email only, with wait, while a factor already counts; `limited`: the
     * 3-per-7-days limit after a cancel (D-081 C16) is reached, so no email-only ticket.
     */
    resumed?: { limited: boolean },
  ) => Promise<{ registrationTicket: string; registrationExpiresAt: string } | undefined>;
}

const SetPinInput = authSecurityMethods.setPin.input;
const VerifyPinInput = authSecurityMethods.verifyPin.input;
const RedeemInput = authSecurityMethods.redeemApproval.input;
const AllowanceInput = z.strictObject({ userId: Uuid });
const BoundLink = z.object({
  refType: RefType,
  refId: Uuid,
  amountCents: PositiveCents,
  summaryHash: SummaryHash,
});

/** The pages whose PIN `verifyPin` takes (the contract's route; D-166 adds the booking pages). */
const VERIFY_PURPOSES = ["pin_approve", "muse_link", "final_price", "late_cancel"] as const;

const HOUR_MS = 60 * 60_000;
const INACTIVE_MS = INACTIVE_DAYS * 24 * HOUR_MS;

type Refusal = Parameters<typeof refuse>[0];
/** The outcome of a transaction that wrote what it had to and then refuses (a wrong try). */
interface Refused {
  refused: Refusal;
}

const refused = (code: Refusal): Refused => ({ refused: code });
const isRefused = (value: unknown): value is Refused =>
  value !== null && typeof value === "object" && "refused" in value;

export function hasherOf(deps: PinDeps): PinHasher {
  if (deps.pinHasher === undefined) throw invariant("UNAVAILABLE", "no PIN pepper configured");
  return deps.pinHasher;
}

/** A live link of one of `purposes`; LINK_INVALID, LINK_USED or LINK_EXPIRED otherwise. */
export async function liveLink(
  deps: Pick<PinDeps, "store" | "now">,
  token: string,
  purposes: readonly string[],
): Promise<LinkRow> {
  const link = await deps.store.findLinkByTokenHash(await sha256Hex(token));
  if (link === undefined || !purposes.includes(link.purpose)) throw refuse("LINK_INVALID");
  if (link.usedAt !== undefined) throw refuse("LINK_USED");
  if (link.expiresAt.getTime() <= deps.now()) throw refuse("LINK_EXPIRED");
  return link;
}

async function event<Type extends string, Data extends z.ZodType>(
  tx: PinTx,
  deps: Pick<PinDeps, "now">,
  def: EventDef<Type, Data>,
  data: z.input<Data>,
  userId: string,
  correlationId: string,
  idempotencyKey: string,
): Promise<void> {
  const envelope = buildEnvelope(
    def,
    { data, correlationId, idempotencyKey, actor: { kind: "user", id: userId } },
    deps.now,
  );
  await tx.writeEvent(envelope);
}

async function blockSet(
  tx: PinTx,
  deps: Pick<PinDeps, "now">,
  userId: string,
  kind: BlockKind,
  until: Date | undefined,
  correlationId: string,
  key: string,
): Promise<void> {
  await tx.insertBlock(userId, kind, until);
  await event(
    tx,
    deps,
    authSecurityEvents["security.block_set"],
    {
      subjectType: "user",
      subjectId: userId,
      kind,
      ...(until === undefined ? {} : { until: until.toISOString() }),
    },
    userId,
    correlationId,
    `security.block_set:${kind}:${key}`,
  );
}

/** The allowance inside a transaction (blocks and spending read there). */
export async function allowanceIn(tx: PinTx, deps: PinDeps, pin: PinRow): Promise<Allowance> {
  const now = deps.now();
  const blocks = await tx.activeBlocks(pin.userId, ALLOWANCE_KINDS);
  const cap = capWindow(blocks, now);
  const spent = cap === undefined ? 0 : await tx.spentSince(pin.userId, cap.since);
  return allowanceOf(pin, blocks, spent, deps.pinSettings.pinResetCooldownCents, now);
}

export const ALLOWANCE_REFUSAL: Partial<Record<BlockKind, Refusal>> = {
  frozen: "ACCOUNT_FROZEN",
  locked: "PIN_LOCKED",
  reset_required: "PIN_RESET_REQUIRED",
};

/** 128 random bits, base64url (22 characters): a PIN approval's or a staff approval's id. */
export function newApprovalId(): string {
  return base64Url(crypto.getRandomValues(new Uint8Array(16)));
}

/**
 * A wrong PIN, wherever it was typed (an approve page, the unfreeze page): it counts toward the
 * lock (5 in a row → LOCKED, a `locked` block, `pin.locked`; otherwise `pin.failed` with the tries
 * left). The caller has checked the PIN is not already LOCKED.
 */
export async function recordWrongPin(
  tx: PinTx,
  deps: Pick<PinDeps, "now">,
  userId: string,
  correlationId: string,
): Promise<"PIN_LOCKED" | "PIN_INCORRECT"> {
  const { failedAttempts, locked } = await tx.recordFailure(userId, MAX_PIN_TRIES);
  // A fresh key per try: the count can repeat (after a right PIN or a reset), a key never must.
  const key = crypto.randomUUID();
  if (locked) {
    await blockSet(tx, deps, userId, "locked", undefined, correlationId, key);
    await event(tx, deps, authSecurityEvents["pin.locked"], { userId, attemptsLeft: 0 }, userId,
      correlationId, `pin.locked:${key}`); // prettier-ignore
    return "PIN_LOCKED";
  }
  await event(
    tx,
    deps,
    authSecurityEvents["pin.failed"],
    { userId, attemptsLeft: Math.max(0, MAX_PIN_TRIES - failedAttempts) },
    userId,
    correlationId,
    `pin.failed:${key}`,
  );
  return "PIN_INCORRECT";
}

// verifyPin ---------------------------------------------------------------------------------------

export async function verifyPin(
  deps: PinDeps,
  input: unknown,
  correlationId: string,
): Promise<{ ok: true }> {
  const parsed = VerifyPinInput.safeParse(input);
  if (!parsed.success) throw refuse("VALIDATION_FAILED");
  const hasher = hasherOf(deps);
  // One form for the card id: the approval's uuid column and the event both carry it lower case,
  // as the wallet compares it by string (the final review's L3).
  const savedCardId = parsed.data.savedCardId?.toLowerCase();
  const pointsUsed = parsed.data.pointsUsed ?? 0;
  const link = await liveLink(deps, parsed.data.token, VERIFY_PURPOSES);
  const purpose = link.purpose as (typeof VERIFY_PURPOSES)[number];
  // The points are a `pin_approve` link's only (D-156 item 1; none on bookings, D-166 item 12); the
  // card a `pin_approve` or `final_price` link's: a Muse link and a late cancel spend nothing.
  if (purpose !== "pin_approve" && parsed.data.pointsUsed !== undefined) {
    throw refuse("VALIDATION_FAILED");
  }
  if ((purpose === "muse_link" || purpose === "late_cancel") && savedCardId !== undefined) {
    throw refuse("VALIDATION_FAILED");
  }
  // Muse linking (§24: OTP then PIN on the muse_link page) is built with mcp-connector-service.
  if (purpose === "muse_link") throw invariant("UNAVAILABLE", "muse_link PIN not built");
  // D-169 M1: a final price not above the approved amount has no extra and takes no PIN.
  if (purpose === "final_price" && link.amountCents === undefined) {
    throw refuse("INVALID_TRANSITION");
  }
  // A late cancel holds and redeems nothing (D-169 item 4): no card, no first-spend code (L5), no
  // post-reset cap, no redeemable approval; its `pin.verified` only tells order-booking (D-170).
  const spends = purpose !== "late_cancel";
  // The approval names a card, never leaving the choice to the wallet, which holds only on that card
  // and only if it is the customer's (D-156, owner amendment 2026-12-07, item 5). Optional in the
  // contract's schema, required here: refused before the PIN.
  if (spends && savedCardId === undefined) throw refuse("VALIDATION_FAILED");
  // The card pays what the points leave, never nothing: points worth the whole amount are refused
  // before any hash (order-booking caps them at the service fee plus commission, D-089 item 5).
  if (cardAmount(link.amountCents ?? 0, pointsUsed) <= 0) throw refuse("VALIDATION_FAILED");

  const state = await deps.pinStates.get(link.userId);
  if (
    spends &&
    (await otpRequiredFor(deps, { ...link, purpose }, state)) &&
    liveOtpVerifiedAt(link, deps.now()) === undefined
  ) {
    throw refuse("OTP_REQUIRED");
  }

  const outcome = await deps.pinStore.transaction(async (tx): Promise<Refused | { ok: true }> => {
    const pin = await tx.pinForUpdate(link.userId);
    if (pin === undefined) throw invariant("LINK_INVALID", "PIN link for a user with no PIN");
    // Every refusal that needs no PIN comes before the hash (D-082 item 2).
    if (pin.lockedAt !== undefined) return refused("PIN_LOCKED");
    if (pin.resetRequiredAt !== undefined) return refused("PIN_RESET_REQUIRED");
    const allowance = await allowanceIn(tx, deps, pin);
    if (allowance.walletApprovals === "blocked") {
      return refused(ALLOWANCE_REFUSAL[allowance.blockKind] ?? "BLOCKED");
    }
    // The post-reset cap counts what the card pays (APPROVAL_SPENT_SQL sums the card amounts).
    const amount = cardAmount(link.amountCents ?? 0, pointsUsed);
    if (spends && allowance.walletApprovals === "capped" && amount > allowance.remainingCents) {
      return refused("PIN_RESET_HOLD");
    }
    // A paid cancellation waits while the post-reset cap runs, whatever its amount, as unfreezing
    // does (D-082 3.2: a reset PIN cannot approve a paid cancellation yet; src/freeze.ts).
    if (!spends && allowance.walletApprovals === "capped") return refused("PIN_RESET_HOLD");

    if (!(await hasher.verify(pin.pinHash, pin.pepperVersion, parsed.data.pin))) {
      return refused(await recordWrongPin(tx, deps, pin.userId, correlationId));
    }

    const used = await tx.useLink(link.id);
    if (used === undefined) return refused("LINK_USED");
    const linkBound = boundOf(used, link.userId);
    const bound = { ...linkBound, amountCents: cardAmount(linkBound.amountCents, pointsUsed) };
    if (bound.amountCents <= 0) throw invariant("LINK_INVALID", "used link's amount changed");
    await tx.recordSuccess(pin.userId, spends);
    if (pin.pepperVersion !== hasher.currentVersion) {
      const next = await hasher.hash(parsed.data.pin);
      await tx.rehash(pin.userId, next.phc, next.pepperVersion, pin.pepperVersion);
    }
    const id = newApprovalId();
    if (spends) {
      await tx.insertApproval({
        id: crypto.randomUUID(),
        approvalHash: await sha256Hex(id),
        linkId: used.id,
        userId: pin.userId,
        ...bound,
        pointsUsed,
        savedCardId,
        validMinutes: APPROVAL_MINUTES,
      });
    }
    await event(
      tx,
      deps,
      authSecurityEvents["pin.verified"],
      {
        userId: pin.userId,
        linkId: used.id,
        approvalId: id,
        ...bound,
        ...(savedCardId === undefined ? {} : { savedCardId }),
        ...(pointsUsed === 0 ? {} : { pointsUsed }),
        purpose,
      },
      pin.userId,
      correlationId,
      `pin.verified:${used.id}`,
    );
    return { ok: true };
  });
  if (isRefused(outcome)) throw refuse(outcome.refused);
  return outcome;
}

/** The card amount: the approved total less 100 cents a point (D-156). */
function cardAmount(totalCents: number, pointsUsed: number): number {
  return totalCents - pointsUsed * POINT_CENTS;
}

/**
 * What a PIN replaced (a reset; a voluntary change, once built, D-081 C4) ends in the same
 * transaction: an approval made with the old PIN (it clears LOCKED and RESET_REQUIRED, which
 * redeemApproval would otherwise stop on), every live Vault pass (D-156 item 11), and the wrong tries
 * kept on the person's `vault` links (D-156 item 13: a link still live then gives up to 4 more
 * against the new PIN).
 */
export async function pinReplacedIn(tx: PinTx, userId: string): Promise<void> {
  await tx.voidApprovals(userId);
  await tx.voidVaultPasses(userId);
  await tx.clearVaultWrongPins(userId);
}

function boundOf(used: UsedLink, userId: string): z.output<typeof BoundLink> {
  if (used.userId !== userId) throw invariant("LINK_INVALID", "used link names another user");
  const bound = BoundLink.safeParse(used);
  if (!bound.success) throw invariant("LINK_INVALID", "pin_approve link without its bound fields");
  return bound.data;
}

// setPin ------------------------------------------------------------------------------------------

/**
 * `setPin` on a `setup` link (the first PIN, at onboarding; D-079: everyone) or a `pin_reset` link.
 * - setup: the one-time code verified on this link (`otp_verified_at`; otherwise FORBIDDEN). With
 *   no PIN yet, the first PIN (not a reset: no cooldown, §7); with one, the existing PIN only
 *   (`resumeSetup`, D-147), never a new one.
 * - pin_reset: only after the link's second factor (and, with the emailed code, the texted code)
 *   passed (`ResetCheckSource`, not built yet: FORBIDDEN until then, D-076), and never while Frozen
 *   (FORBIDDEN, §18). The new PIN must differ from the old one (PIN_REUSED). It clears
 *   LOCKED and RESET_REQUIRED (their blocks lifted), starts the PIN-reset cooldown (D-004: the cap
 *   for `pinResetCooldownHours`), adds the SIM-change block when the lookup reports a change (the
 *   cooldown then runs from its end, D-060), and the `inactive_reset` block after 90+ days without
 *   activity (support's identity check, AUTH.md §2; its review item is admin-service's).
 * Both: the link's own proof first (the code or the factor), then the PIN and its confirmation equal
 * (PIN_MISMATCH), not weak (PIN_WEAK; the phone from user-service, UNAVAILABLE until it answers,
 * FORBIDDEN for a customer with no phone on file, D-085 item 4);
 * the link is used once, before any hashing, in the transaction that sets the PIN.
 */
export async function setPin(
  deps: PinDeps,
  input: unknown,
  correlationId: string,
): Promise<{ ok: true; registrationTicket?: string; registrationExpiresAt?: string }> {
  const parsed = SetPinInput.safeParse(input);
  if (!parsed.success) throw refuse("VALIDATION_FAILED");
  const hasher = hasherOf(deps);
  const { token, pin, pinConfirm, passkeyPass, emailPass } = parsed.data;
  const passes = { passkeyPass, emailPass };
  const link = await liveLink(deps, token, ["setup", "pin_reset"]);
  // The link's own proof comes first, before anything about the PIN typed.
  if (link.purpose === "setup") {
    if (link.otpVerifiedAt === undefined) throw refuse("FORBIDDEN");
  } else if (!(await deps.resetChecks.factorPassed(link, passes))) {
    // The factor is this browser's: the pass it presents (D-093 readings, H1; D-094).
    throw refuse("FORBIDDEN");
  }
  if (!sameDigits(pin, pinConfirm)) throw refuse("PIN_MISMATCH");
  // Setup resumed (D-147): the person stopped after setting a PIN; the existing PIN, never a new one.
  if (link.purpose === "setup" && (await deps.pinStore.findPin(link.userId)) !== undefined) {
    return resumeSetup(deps, hasher, link, pin, correlationId);
  }
  const profile = await deps.profiles.get(link.userId, correlationId);
  if (profile === undefined) throw invariant("UNAVAILABLE", "user profile unavailable");
  // A phone first (D-085 item 4): a customer known only by a WhatsApp id adds and verifies a phone
  // before setting a PIN; until then FORBIDDEN, the contract's code for "not allowed yet".
  if (profile.phoneE164 === undefined) throw refuse("FORBIDDEN");
  if (isWeakPin(pin, profile.phoneE164)) throw refuse("PIN_WEAK");

  if (link.purpose === "setup") {
    // The link is used first, in the same transaction: a second post waits on its row and finds it
    // used, so parallel posts cost one hash. Any refusal after it rolls the use back.
    await deps.pinStore.transaction(async (tx) => {
      if ((await tx.useLink(link.id)) === undefined) throw refuse("LINK_USED");
      // No first PIN while Frozen: it could unfreeze the account (slice 3 review).
      if ((await tx.activeBlocks(link.userId, ["frozen"])).length > 0) throw refuse("FORBIDDEN");
      if ((await tx.pinForUpdate(link.userId)) !== undefined) throw refuse("FORBIDDEN");
      const { phc, pepperVersion } = await hasher.hash(pin);
      if (!(await tx.insertPin(link.userId, phc, pepperVersion))) throw refuse("FORBIDDEN");
      await event(tx, deps, authSecurityEvents["pin.set"], { userId: link.userId }, link.userId,
        correlationId, `pin.set:${link.id}`); // prettier-ignore
    });
    // The page that set the PIN may register one passkey now (D-093 item 1). A failure here leaves
    // the PIN set and offers no ticket: a passkey can still be added later.
    const ticket = await deps.registrationTickets?.(link.userId, link.id).catch(() => undefined);
    return ticket === undefined ? { ok: true } : { ok: true, ...ticket };
  }

  // The pass is used once, after the PIN rules passed (a typo costs no new passkey check) and
  // before the PIN changes: a pass already used, or used meanwhile, sets nothing.
  if (!(await deps.resetChecks.useFactor(link, passes))) {
    throw refuse("FORBIDDEN");
  }
  const sim = await deps.resetChecks.simChange(link.userId);
  await deps.pinStore.transaction(async (tx) => {
    const current = await tx.pinForUpdate(link.userId);
    if (current === undefined) throw refuse("FORBIDDEN");
    // A reset is refused while Frozen (§18); setPin's contract has no ACCOUNT_FROZEN: FORBIDDEN.
    if ((await tx.activeBlocks(link.userId, ["frozen"])).length > 0) throw refuse("FORBIDDEN");
    if ((await tx.useLink(link.id)) === undefined) throw refuse("LINK_USED");
    if (await hasher.verify(current.pinHash, current.pepperVersion, pin)) {
      throw refuse("PIN_REUSED");
    }
    const next = await hasher.hash(pin);
    await tx.replacePin(link.userId, next.phc, next.pepperVersion);
    // Nothing made with the old PIN survives the reset: approvals, Vault passes, kept tries.
    await pinReplacedIn(tx, link.userId);
    const key = link.id;
    for (const kind of await tx.liftBlocks(link.userId, ["locked", "reset_required"])) {
      await event(tx, deps, authSecurityEvents["security.block_lifted"],
        { subjectType: "user", subjectId: link.userId, kind }, link.userId, correlationId,
        `security.block_lifted:${kind}:${key}`); // prettier-ignore
    }
    const now = deps.now();
    if (now - lastPinActivity(current).getTime() >= INACTIVE_MS) {
      // [CONFIRM owner, D-085 "Also open"] the cap below still runs from now while this block
      // waits for support, so a block lifted after 24 hours leaves no cap.
      await blockSet(tx, deps, link.userId, "inactive_reset", undefined, correlationId, key);
    }
    let capFrom = now;
    if (sim === "changed") {
      const simUntil = new Date(now + deps.pinSettings.simChangeHoldHours * HOUR_MS);
      await blockSet(tx, deps, link.userId, "sim_change", simUntil, correlationId, key);
      capFrom = simUntil.getTime();
    }
    const capUntil = new Date(capFrom + deps.pinSettings.pinResetCooldownHours * HOUR_MS);
    await blockSet(tx, deps, link.userId, "post_reset_cap", capUntil, correlationId, key);
    await event(tx, deps, authSecurityEvents["pin.reset"],
      { userId: link.userId, spendHoldUntil: capUntil.toISOString() }, link.userId, correlationId,
      `pin.reset:${key}`); // prettier-ignore
  });
  return { ok: true };
}

/**
 * `setPin` on a `setup` link whose person already has a PIN (D-147): the existing PIN uses the link
 * and answers the same registration ticket a new PIN would, so the passkey and email steps go on.
 * In one transaction with the PIN row locked, as `verifyPin`: Frozen, a SIM-change block and
 * `inactive_reset` (FORBIDDEN, as registration), LOCKED and RESET_REQUIRED are refused before any hash; a wrong PIN counts toward the same lock
 * (`recordWrongPin`) and leaves the link usable; the right one resets the count (not a spend),
 * re-hashes an old pepper and uses the link once. The PIN is never replaced, and no `pin.set` is
 * written again (user-service already has `pinSetAt`).
 */
async function resumeSetup(
  deps: PinDeps,
  hasher: PinHasher,
  link: LinkRow,
  typed: string,
  correlationId: string,
): Promise<{ ok: true; registrationTicket?: string; registrationExpiresAt?: string }> {
  const outcome = await deps.pinStore.transaction(
    async (tx): Promise<Refused | { ok: true; limited: boolean }> => {
      const pin = await tx.pinForUpdate(link.userId);
      if (pin === undefined) throw invariant("UNAVAILABLE", "setup PIN gone after it was read");
      // The blocks that hold a factor's registration (src/passkeys.ts REGISTRATION_HELD; LOCKED and
      // RESET_REQUIRED have their own codes below), refused before any hash as verifyPin does.
      const held = await tx.activeBlocks(link.userId, ["frozen", "sim_change", "inactive_reset"]);
      if (held.length > 0) return refused("FORBIDDEN");
      if (pin.lockedAt !== undefined) return refused("PIN_LOCKED");
      if (pin.resetRequiredAt !== undefined) return refused("PIN_RESET_REQUIRED");
      if (!(await hasher.verify(pin.pinHash, pin.pepperVersion, typed))) {
        return refused(await recordWrongPin(tx, deps, pin.userId, correlationId));
      }
      if ((await tx.useLink(link.id)) === undefined) return refused("LINK_USED");
      await tx.recordSuccess(pin.userId, false);
      if (pin.pepperVersion !== hasher.currentVersion) {
        const next = await hasher.hash(typed);
        await tx.rehash(pin.userId, next.phc, next.pepperVersion, pin.pepperVersion);
      }
      // D-081 C16, as the factor page counts it: an email-only ticket counts toward it, and once it
      // is reached the PIN still finishes setup but no email-only ticket is given (owner, D-147).
      return { ok: true, limited: await tx.factorPagesLimited(pin.userId) };
    },
  );
  if (isRefused(outcome)) throw refuse(outcome.refused);
  const ticket = await deps
    .registrationTickets?.(link.userId, link.id, { limited: outcome.limited })
    .catch(() => undefined);
  return ticket === undefined ? { ok: true } : { ok: true, ...ticket };
}

// redeemApproval ----------------------------------------------------------------------------------

/**
 * `redeemApproval` (§8, D-005): yes once, before expiry, only when every bound field matches; a
 * retry with the same idempotencyKey gets the same answer. Anything else is APPROVAL_INVALID, one
 * answer for every reason. Needs no pepper.
 */
export async function redeemApproval(
  deps: Pick<PinDeps, "pinStore">,
  input: unknown,
): Promise<{ approved: true }> {
  const parsed = RedeemInput.safeParse(input);
  if (!parsed.success) throw refuse("VALIDATION_FAILED");
  const { approvalId: id, bound, idempotencyKey } = parsed.data;
  // Bound exactly, both ways: absent points are 0; an absent card matches only an approval that
  // named none, given before verifyPin required one (D-156, owner amendment 2026-12-07).
  const ok = await deps.pinStore.redeemApproval(
    await sha256Hex(id),
    {
      userId: bound.userId,
      refType: bound.refType,
      refId: bound.refId,
      amountCents: bound.amountCents,
      pointsUsed: bound.pointsUsed ?? 0,
      savedCardId: bound.savedCardId,
    },
    idempotencyKey,
  );
  if (!ok) throw refuse("APPROVAL_INVALID");
  return { approved: true };
}

// getSpendAllowance -------------------------------------------------------------------------------

type AllowanceOutput = z.output<typeof authSecurityMethods.getSpendAllowance.output>;

/** `getSpendAllowance` (§7, D-004, D-060): what order-booking may plan on the wallet. */
export async function getSpendAllowance(deps: PinDeps, input: unknown): Promise<AllowanceOutput> {
  const parsed = AllowanceInput.safeParse(input);
  if (!parsed.success) throw refuse("VALIDATION_FAILED");
  const pin = await deps.pinStore.findPin(parsed.data.userId);
  if (pin === undefined) throw refuse("NOT_FOUND");
  const allowance = await deps.pinStore.transaction((tx) => allowanceIn(tx, deps, pin), "read");
  const until = (date: Date | undefined) =>
    date === undefined ? {} : { until: date.toISOString() };
  const output =
    allowance.walletApprovals === "allowed"
      ? { walletApprovals: "allowed" }
      : allowance.walletApprovals === "blocked"
        ? { walletApprovals: "blocked", blockKind: allowance.blockKind, ...until(allowance.until) }
        : {
            walletApprovals: "capped",
            blockKind: "post_reset_cap",
            remainingCents: allowance.remainingCents,
            ...until(allowance.until),
          };
  const checked = authSecurityMethods.getSpendAllowance.output.safeParse(output);
  if (!checked.success) throw invariant("INTERNAL_ERROR", "output fails the contract");
  return checked.data;
}
