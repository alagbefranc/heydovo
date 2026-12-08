import { authSecurityEvents, authSecurityMethods } from "@heydovo/contracts";
import type { BlockKind, LinkPurpose } from "@heydovo/contracts";

import { liftRule } from "./lift-rules";
import type { FreezeCause } from "./pin-store";
import type { Defer } from "./email-codes";
import type { EmailStore } from "./email-store";
import type { Logger } from "./lib/logger";
import { unfreezeFactor } from "./passkeys";
import type { PasskeyDeps } from "./passkeys";
import { writeOutboxEvent } from "./outbox-events";
import type { PinDeps } from "./pins";
import { hasherOf, liveLink, recordWrongPin } from "./pins";
import { refuse } from "./refuse";
import { verifyStaffSession } from "./sessions";
import type { SessionDeps } from "./sessions";
import { freshTwoFactor, redeemForLift } from "./staff-approvals";
import { dropAddresses } from "./user-service";
import type { EmailAddressSink } from "./user-service";

/**
 * Freezes and lifts (docs/ALGORITHMS.md §18; D-035, D-047, D-059, D-074, D-081 C5, D-082 3.10).
 * services/auth-security-service/CLAUDE.md, "Built (step 6, slice 3)".
 *
 * `freeze`, from the `not_me` page (the link is the proof; a freeze only makes things stricter, so
 * it needs no PIN): in one transaction the link is used once, the account is Frozen (a `frozen`
 * block, cause `not_me`), every open PIN and payment link is voided (`pin_approve`, `pay_link`,
 * `topup`, `muse_link`, `pin_reset`) and so is every unredeemed approval (`pin_approvals.voided_at`)
 * and every open staff approval to lift a freeze already on the account (a new incident),
 * and `security.block_set` goes to the outbox. Frozen twice is one freeze. The button-token path
 * (agent-orchestrator, [Q6], step 8) and the typed code (gone, D-074) are not taken here.
 *
 * `unfreeze`, the owner's own (D-059): the `unfreeze` link confirmed with a one-time code, then the
 * PIN. Only when every active freeze is the owner's own "That wasn't me" (any other freeze is
 * BLOCK_NOT_LIFTABLE), and never while the PIN-reset cooldown, a SIM-change block or an
 * `inactive_reset` block is active (D-047: after a SIM swap the link, the code and the new PIN can
 * all be the attacker's; `inactive_reset` is read the same way, since its new PIN waits for support).
 * The support-reset block (D-081 C2) has no block kind yet [CONFIRM]. Everything that refuses
 * without the PIN is checked before hashing; a wrong PIN counts toward the lock as anywhere else.
 * Pending, as the factors are not built: with a passkey or a confirmed email the factor is needed
 * too (the passkey replacing the texted code, D-081 C5, D-082 3.10), and a PIN set through the
 * name-and-address fallback cannot unfreeze for 72 hours and a clean lookup (D-082 3.2).
 *
 * `liftBlock`, staff (§18): the staff session goes from the admin portal straight here and is
 * checked as `verifyStaffSession` checks it (owner, support or finance), with a 2FA within the
 * last 10 minutes (D-088 item 4); a reason is required; the
 * identity check must have passed for a customer's block; the rule per kind (and a freeze's cause)
 * is src/lift-rules.ts; where it needs two staff members, another staff member's `lift_block`
 * approval for this block is redeemed in the lift's own transaction (src/staff-approvals.ts), so a
 * refused lift spends no approval, and the lifter's own approval never counts. A SIM-change block
 * waits for the identity check auth-security records itself (D-087): BLOCK_NOT_LIFTABLE until then.
 * A retry with the same idempotency key by the same staff member answers yes again.
 *
 * Every freeze and lift writes `security_events` (no code, PIN, token or approval id).
 */

/**
 * Open links a freeze voids: those that take a PIN or a payment, and the setup, privacy and
 * clients pages (§18's "address and profile changes"), so a setup link read in the shared Telnyx
 * account cannot set a PIN that would then unfreeze the account (slice 3 review), and an email's
 * confirm link (slice 6 part 3b-1).
 */
export const FREEZE_VOIDS: readonly LinkPurpose[] = [
  "pin_approve",
  "pay_link",
  "topup",
  "muse_link",
  "pin_reset",
  "setup",
  "privacy",
  "clients",
  // A waiting email's confirm link (D-079: no factor while Frozen; its email is cancelled too).
  "email_confirm",
  // The factor page (D-079: no factor added while Frozen).
  "factor",
  // The booking pages (D-169 items 4, 13; contract note on createSecureLink).
  "final_price",
  "late_cancel",
];
/** Blocks during which only staff may lift a freeze (D-047, D-059, D-081 readings). */
const UNFREEZE_REFUSED: readonly BlockKind[] = ["post_reset_cap", "sim_change", "inactive_reset"];

export type FreezeDeps = PinDeps &
  SessionDeps &
  Pick<PasskeyDeps, "passkeys" | "webauthn"> & {
    emails: EmailStore;
    emailAddresses?: EmailAddressSink | undefined;
    logger: (correlationId: string) => Logger;
  };

type Refusal = Parameters<typeof refuse>[0];
const FreezeInput = authSecurityMethods.freeze.input;
const UnfreezeInput = authSecurityMethods.unfreeze.input;
const LiftInput = authSecurityMethods.liftBlock.input;
const LIFTING_ROLES: ReadonlySet<string> = new Set(["owner", "support", "finance"]);

export async function freeze(
  deps: FreezeDeps,
  input: unknown,
  correlationId: string,
  defer: Defer,
): Promise<{ frozen: "account" }> {
  const parsed = FreezeInput.safeParse(input);
  if (!parsed.success || parsed.data.linkToken === undefined) throw refuse("VALIDATION_FAILED");
  // The factor-cancel page also offers the freeze (D-079 readings).
  const link = await liveLink(deps, parsed.data.linkToken, [
    "not_me",
    "factor_cancel",
    "factor_undo",
  ]);
  const userId = link.userId;
  // The factor-cancel and factor-undo pages' freezes are staff-only (D-097 item 5, D-094 item 6):
  // unfreeze refuses any cause but `not_me`, so whoever holds the texts and the PIN cannot lift it.
  // The undo's freeze suspends the change and never reverts it by itself (D-096 item 6).
  const cause: FreezeCause =
    link.purpose === "factor_cancel"
      ? "factor_cancel"
      : link.purpose === "factor_undo"
        ? "factor_undo"
        : "not_me";

  let cancelled: string[] = [];
  const outcome = await deps.pinStore.transaction(async (tx): Promise<Refusal | undefined> => {
    // The lock createSecureLink takes: two taps make one freeze, and no link created meanwhile
    // survives it.
    await tx.lockSubject(`authsec.links:${userId}`);
    if ((await tx.useLink(link.id)) === undefined) return "LINK_USED";
    const active = await tx.activeFreezes(userId);
    const already = active.some((row) => row.cause === cause);
    // A new incident: approvals given to lift the freeze before it are stale (review fix 5).
    if (active.length > 0) await tx.voidLiftApprovals(active.map((row) => row.id));
    if (!already) {
      const blockId = await tx.insertFreeze(userId, cause);
      await tx.insertSecurityEvent({
        subjectType: "user",
        subjectId: userId,
        kind: "frozen",
        detail: { blockId, cause, by: "owner" },
      });
      await writeOutboxEvent(tx, deps.now, authSecurityEvents["security.block_set"], {
        // The cause: on not_me, user-service removes PIN-linked WhatsApp identities (D-106).
        data: { subjectType: "user", subjectId: userId, kind: "frozen", cause },
        actor: { kind: "user", id: userId },
        correlationId,
        idempotencyKey: `security.block_set:frozen:${link.id}`,
      });
    }
    await tx.voidLinks(userId, FREEZE_VOIDS, undefined);
    await tx.voidApprovals(userId);
    // In the same transaction: a live registration ticket dies (D-093 review M-b), and a factor
    // that does not count yet is cancelled (D-079, D-081 C19).
    await tx.voidPasskeyTickets(userId);
    await tx.voidEmailCodes(userId);
    cancelled = await tx.cancelPendingFactors(userId, "freeze");
    return undefined;
  });
  if (outcome !== undefined) throw refuse(outcome);
  // A cancelled replacement's address: user-service drops it, restoring the previous one (D-100).
  if (cancelled.length > 0) {
    const log = deps.logger(correlationId);
    defer(dropAddresses(deps.emailAddresses, deps.emails, log, userId, cancelled, correlationId));
  }
  return { frozen: "account" };
}

export async function unfreeze(
  deps: FreezeDeps,
  input: unknown,
  correlationId: string,
): Promise<{ ok: true }> {
  const parsed = UnfreezeInput.safeParse(input);
  if (!parsed.success) throw refuse("VALIDATION_FAILED");
  const hasher = hasherOf(deps);
  const link = await liveLink(deps, parsed.data.token, ["unfreeze"]);
  const userId = link.userId;
  // With a passkey that counts, this browser's pass from its check on the link, and no texted
  // code; without one, the code (D-093 item 2, D-081 C5): both before any hash.
  const factor = await unfreezeFactor(deps, link, {
    passkeyPass: parsed.data.passkeyPass,
    emailPass: parsed.data.emailPass,
  });
  // Used once, before the PIN is looked at: each PIN try needs a new check.
  if (!(await factor.use())) throw refuse("FORBIDDEN");

  const outcome = await deps.pinStore.transaction(async (tx): Promise<Refusal | undefined> => {
    const pin = await tx.pinForUpdate(userId);
    if (pin === undefined) return "BLOCK_NOT_LIFTABLE";
    // Every refusal that needs no PIN comes before the hash (D-082 item 2).
    const freezes = await tx.activeFreezes(userId);
    if (freezes.length === 0 || freezes.some((row) => row.cause !== "not_me")) {
      return "BLOCK_NOT_LIFTABLE";
    }
    if ((await tx.activeBlocks(userId, UNFREEZE_REFUSED)).length > 0) return "BLOCK_NOT_LIFTABLE";
    // A PIN set or reset after the freeze may be whoever froze it out's: only staff lift it then.
    const pinChangedAt = Math.max(pin.setAt.getTime(), pin.resetAt?.getTime() ?? 0);
    if (freezes.some((row) => row.setAt.getTime() <= pinChangedAt)) return "BLOCK_NOT_LIFTABLE";
    // A SIM-change block stays while another risk signal is open (§18; this freeze is one), so one
    // still running when the freeze was set, and not lifted by staff since the last reset, counts
    // even past its `until`. One that had already ended before the freeze does not (N1).
    const frozenAt = new Date(Math.min(...freezes.map((row) => row.setAt.getTime())));
    if ((await tx.unliftedSimChanges(userId, pin.resetAt, frozenAt)) > 0) {
      return "BLOCK_NOT_LIFTABLE";
    }
    if (pin.lockedAt !== undefined) return "PIN_LOCKED";
    // An exposed PIN cannot unfreeze, and a reset waits while Frozen: staff lift it (§18).
    if (pin.resetRequiredAt !== undefined) return "BLOCK_NOT_LIFTABLE";

    if (!(await hasher.verify(pin.pinHash, pin.pepperVersion, parsed.data.pin))) {
      return recordWrongPin(tx, deps, userId, correlationId);
    }
    if ((await tx.useLink(link.id)) === undefined) return "LINK_USED";
    await tx.recordSuccess(userId, false);
    if (pin.pepperVersion !== hasher.currentVersion) {
      const next = await hasher.hash(parsed.data.pin);
      await tx.rehash(userId, next.phc, next.pepperVersion, pin.pepperVersion);
    }
    const lifted = await tx.liftOwnFreezes(userId);
    await tx.insertSecurityEvent({
      subjectType: "user",
      subjectId: userId,
      kind: "unfrozen",
      detail: { blockIds: lifted, by: "owner" },
    });
    for (const blockId of lifted) {
      await writeOutboxEvent(tx, deps.now, authSecurityEvents["security.block_lifted"], {
        data: { subjectType: "user", subjectId: userId, kind: "frozen" },
        actor: { kind: "user", id: userId },
        correlationId,
        idempotencyKey: `security.block_lifted:${blockId}`,
      });
    }
    return undefined;
  });
  if (outcome !== undefined) throw refuse(outcome);
  return { ok: true };
}

export async function liftBlock(
  deps: FreezeDeps,
  input: unknown,
  correlationId: string,
): Promise<{ ok: true }> {
  const parsed = LiftInput.safeParse(input);
  if (!parsed.success) throw refuse("VALIDATION_FAILED");
  const request = parsed.data;
  const staff = await verifyStaffSession(deps, { jwt: request.staffJwt }, correlationId);
  if (!LIFTING_ROLES.has(staff.role)) throw refuse("FORBIDDEN");
  // A lift needs a 2FA within the last 10 minutes, as an approval does (D-088 item 4).
  if (!freshTwoFactor(staff.twoFactorAt, deps.now())) throw refuse("TWO_FACTOR_REQUIRED");
  const reason = request.reason.trim();
  if (reason === "") throw refuse("VALIDATION_FAILED");
  const staffId = staff.staffId.toLowerCase();
  const key = request.idempotencyKey;

  const outcome = await deps.pinStore.transaction(async (tx): Promise<Refusal | undefined> => {
    const block = await tx.blockForUpdate(request.blockId.toLowerCase());
    if (block === undefined) return "NOT_FOUND";
    if (block.liftedAt !== undefined) {
      // A retry of this lift by the same staff member: the same answer.
      return block.liftKey === key && block.liftedBy === staffId ? undefined : "BLOCK_NOT_LIFTABLE";
    }
    if (block.until !== undefined && block.until.getTime() <= deps.now()) {
      return "BLOCK_NOT_LIFTABLE";
    }
    // The fraud and chargeback flags are not known here yet (no chargeback.* consumer): undefined
    // counts as open, so a fraud freeze needs two until they are (src/lift-rules.ts).
    const rule = liftRule(block.kind, block.cause, undefined);
    // [CONFIRM owner, D-087 item 2] the SIM-change lift waits for the recorded identity check.
    if (rule === "never" || rule === "identity_check_pending") return "BLOCK_NOT_LIFTABLE";
    // Kept as the contract has it until the recorded identity check replaces it (D-087 item 2).
    if (block.subjectType === "user" && !request.identityCheck.passed) return "FORBIDDEN";
    let approvedBy: string[] = [];
    if (rule === "two") {
      if (request.approvalIds === undefined) return "STAFF_APPROVAL_REQUIRED";
      // Throws APPROVAL_INVALID, rolling the transaction back, unless every id counts.
      approvedBy = await redeemForLift(tx, deps.now(), {
        approvalIds: request.approvalIds,
        blockId: block.id,
        lifterStaffId: staffId,
        idempotencyKey: key,
      });
    }
    // Throws (not returns) so the approvals just redeemed are rolled back with the refusal.
    if (!(await tx.liftBlock(block.id, staffId, reason, key))) throw refuse("BLOCK_NOT_LIFTABLE");
    await tx.insertSecurityEvent({
      subjectType: block.subjectType,
      subjectId: block.subjectId,
      kind: "block_lifted",
      detail: {
        blockId: block.id,
        blockKind: block.kind,
        by: "staff",
        staffId,
        identityCheckPassed: request.identityCheck.passed,
        checks: request.identityCheck.checks,
        secondApproval: rule === "two",
        approvedBy,
      },
    });
    await writeOutboxEvent(tx, deps.now, authSecurityEvents["security.block_lifted"], {
      data: {
        subjectType: block.subjectType,
        subjectId: block.subjectId,
        kind: block.kind,
        liftedBy: staffId,
      },
      actor: { kind: "staff", id: staffId, via: "admin_portal" },
      correlationId,
      idempotencyKey: `security.block_lifted:${block.id}`,
    });
    return undefined;
  });
  if (outcome !== undefined) throw refuse(outcome);
  return { ok: true };
}
