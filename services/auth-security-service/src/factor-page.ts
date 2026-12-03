import { authSecurityEvents, authSecurityMethods } from "@heydovo/contracts";

import type { EmailStore } from "./email-store";
import { factorsNow, issueRegistrationTicket, refuseIfHeld, REGISTRATION_HELD } from "./passkeys";
import type { PasskeyDeps } from "./passkeys";
import type { Defer } from "./email-codes";
import { factorChangedData, writeOutboxEvent } from "./outbox-events";
import type { FactorsNow } from "./outbox-events";
import type { PinTx } from "./pin-store";
import { hasherOf, liveLink, recordWrongPin } from "./pins";
import type { PinDeps } from "./pins";
import type { LinkRow } from "./store";
import type { Logger } from "./lib/logger";
import { dropAddresses } from "./user-service";
import type { EmailAddressSink } from "./user-service";
import { invariant, refuse } from "./refuse";

type Refusal = Parameters<typeof refuse>[0];

/**
 * The factor page (D-079, D-081 C16, C19, D-094 item 5, D-096 items 3 to 7).
 * `startFactorAdd`: the `factor` link (15 minutes), its texted code, then the current PIN; the
 * answer is the same registration ticket `setPin` gives a setup page, so `startPasskeyRegistration`
 * / `finishPasskeyRegistration` and `addEmail` do the rest. A ticket from a `factor` link `waits`:
 * its factor counts only after 72 hours outside a SIM-change block, PIN lock or reset-required
 * (src/db.ts `FACTOR_COUNTS`), and `security.factor_added` goes to the outbox with it, so
 * notification-service texts the cancel link (D-096 item 3). A freeze cancels it. With a factor
 * that counts (3c), that factor's pass approves adding another (which waits too, with
 * `security.factor_changed` for the undo text) or `removeFactor`.
 * `cancelFactor`: the `factor_cancel` link (72 hours) cancels every factor that does not count yet
 * and voids live tickets.
 */

export type FactorPageDeps = PinDeps &
  PasskeyDeps & {
    emails?: EmailStore;
    emailAddresses?: EmailAddressSink | undefined;
    logger: (correlationId: string) => Logger;
  };

interface Passes {
  passkeyPass?: string | undefined;
  emailPass?: string | undefined;
}

/**
 * The factor page before its PIN: the link, its texted code, the holds, then either the counting
 * factor's pass from a check on this link (a change, D-079: the passkey when one decides, else the
 * email, never a downgrade; used here, so a wrong PIN needs a new check) or, for a first factor,
 * the SIM-change lookup. Answers whether a factor counted.
 */
async function beforePin(
  deps: FactorPageDeps,
  token: string,
  passes: Passes,
): Promise<{ link: LinkRow; before: FactorsNow }> {
  if (deps.webauthn === undefined) throw invariant("UNAVAILABLE", "factor page: no relying party");
  const link = await liveLink(deps, token, ["factor"]);
  if (link.otpVerifiedAt === undefined) throw refuse("OTP_REQUIRED");
  await refuseIfHeld(deps, link.userId);
  const before = await factorsNow(deps, link.userId);
  if (before.counted) {
    if (!(await deps.resetChecks.useFactor(link, passes))) throw refuse("FORBIDDEN");
  } else if ((await deps.resetChecks.simChange(link.userId)) === "changed") {
    // A reported SIM change or port refuses a first factor (support instead); a lookup that
    // cannot answer does not (D-081 C19: the PIN, the 72 hours and the cancel text protect it).
    throw refuse("FORBIDDEN");
  }
  return { link, before };
}

/**
 * The PIN, in one transaction with the PIN row locked: the holds again (a freeze or block that
 * landed after `refuseIfHeld`), the 7-day limit for adding, the PIN (a wrong one counts), the link
 * used, then `act` in the same transaction.
 */
async function withPin(
  deps: FactorPageDeps,
  link: LinkRow,
  pin: string,
  correlationId: string,
  options: { limited: boolean },
  act: (tx: PinTx) => Promise<void>,
): Promise<void> {
  const hasher = hasherOf(deps);
  const userId = link.userId;
  // shortcut: two pages opened at once can pass the 3-per-7-days count together (one extra);
  // upgrade with a per-person lock if it matters.
  const outcome = await deps.pinStore.transaction(async (tx): Promise<Refusal | undefined> => {
    const row = await tx.pinForUpdate(userId);
    if (row === undefined) return "FORBIDDEN";
    if (row.lockedAt !== undefined) return "PIN_LOCKED";
    if (
      row.resetRequiredAt !== undefined ||
      (await tx.activeBlocks(userId, REGISTRATION_HELD)).length > 0
    ) {
      return "FORBIDDEN";
    }
    if (options.limited && (await tx.factorPagesLimited(userId))) return "RATE_LIMITED";
    if (!(await hasher.verify(row.pinHash, row.pepperVersion, pin))) {
      return recordWrongPin(tx, deps, userId, correlationId);
    }
    if ((await tx.useLink(link.id)) === undefined) return "LINK_USED";
    await tx.recordSuccess(userId, false);
    await act(tx);
    return undefined;
  });
  if (outcome !== undefined) throw refuse(outcome);
}

export async function startFactorAdd(
  deps: FactorPageDeps,
  input: unknown,
  correlationId: string,
): Promise<{ registrationTicket: string; registrationExpiresAt: string }> {
  const parsed = authSecurityMethods.startFactorAdd.input.safeParse(input);
  if (!parsed.success) throw refuse("VALIDATION_FAILED");
  hasherOf(deps);
  const { token, pin, ...passes } = parsed.data;
  const { link } = await beforePin(deps, token, passes);
  await withPin(deps, link, pin, correlationId, { limited: true }, () => Promise.resolve());
  const ticket = await issueRegistrationTicket(deps, link.userId, link.id);
  if (ticket === undefined) throw invariant("UNAVAILABLE", "factor page: no ticket");
  return ticket;
}

/**
 * Removing a factor (D-079): only with a factor that counts, whose pass approves it. Every factor
 * of that kind goes (counting or waiting), and `security.factor_changed` goes to the outbox in the
 * same transaction, so notification-service texts the undo link and emails the confirmed address.
 */
export async function removeFactor(
  deps: FactorPageDeps,
  input: unknown,
  correlationId: string,
  defer: Defer,
): Promise<{ ok: true }> {
  const parsed = authSecurityMethods.removeFactor.input.safeParse(input);
  if (!parsed.success) throw refuse("VALIDATION_FAILED");
  hasherOf(deps);
  const { token, pin, factor, ...passes } = parsed.data;
  const addresses = deps.emailAddresses;
  if (factor === "email" && addresses === undefined) {
    throw invariant("UNAVAILABLE", "factor page: no user-service");
  }
  const { link, before } = await beforePin(deps, token, passes);
  // Nothing counts, so nothing can approve it; a waiting factor has its own cancel link.
  if (!before.counted) throw refuse("FORBIDDEN");
  const userId = link.userId;
  await withPin(deps, link, pin, correlationId, { limited: false }, async (tx) => {
    // Nothing of that kind: refused, and the transaction (the link's use, the PIN's success)
    // rolls back, so no "removed" alert goes out for nothing.
    if ((await tx.removeFactors(userId, factor)) === 0) throw refuse("FORBIDDEN");
    await writeOutboxEvent(tx, deps.now, authSecurityEvents["security.factor_changed"], {
      data: factorChangedData(userId, factor, "removed", before.address),
      actor: { kind: "user", id: userId },
      correlationId,
      idempotencyKey: `security.factor_changed:removed:${link.id}`,
    });
  });
  if (factor === "email" && addresses !== undefined) {
    // After the answer, like the save (D-099 item 5): a failure leaves the address in
    // user-service, never a factor here, and is logged for staff (no address, no hash).
    defer(
      addresses
        .remove({ userId, idempotencyKey: `email-remove:${link.id}` }, correlationId)
        .catch((error: unknown) => {
          deps.logger(correlationId).error("email_remove_failed", {
            error: error instanceof Error ? error.name : "unknown",
          });
        }),
    );
  }
  return { ok: true };
}

export async function cancelFactor(
  deps: FactorPageDeps,
  input: unknown,
  correlationId: string,
  defer: Defer,
): Promise<{ ok: true }> {
  const parsed = authSecurityMethods.cancelFactor.input.safeParse(input);
  if (!parsed.success) throw refuse("VALIDATION_FAILED");
  const link = await liveLink(deps, parsed.data.token, ["factor_cancel"]);
  // The link is not used: cancelling again is harmless, and the same page's freeze still needs it.
  const cancelled = await deps.pinStore.transaction(async (tx) => {
    await tx.voidPasskeyTickets(link.userId);
    return tx.cancelPendingFactors(link.userId, "customer");
  });
  if (cancelled.length > 0) {
    const log = deps.logger(correlationId);
    defer(
      dropAddresses(deps.emailAddresses, deps.emails, log, link.userId, cancelled, correlationId),
    );
  }
  return { ok: true };
}
