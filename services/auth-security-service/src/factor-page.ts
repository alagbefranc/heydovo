import { authSecurityMethods } from "@heydovo/contracts";

import type { EmailStore } from "./email-store";
import {
  hasCountingPasskey,
  issueRegistrationTicket,
  refuseIfHeld,
  REGISTRATION_HELD,
} from "./passkeys";
import type { PasskeyDeps } from "./passkeys";
import { hasherOf, liveLink, recordWrongPin } from "./pins";
import type { PinDeps } from "./pins";
import { invariant, refuse } from "./refuse";

type Refusal = Parameters<typeof refuse>[0];

/**
 * A first factor added later (D-079, D-081 C16, C19, D-094 item 5, D-096 items 3 to 5).
 * `startFactorAdd`: the `factor` link (15 minutes), its texted code, then the current PIN; the
 * answer is the same registration ticket `setPin` gives a setup page, so `startPasskeyRegistration`
 * / `finishPasskeyRegistration` and `addEmail` do the rest. A ticket from a `factor` link `waits`:
 * its factor counts only after 72 hours outside a SIM-change block, PIN lock or reset-required
 * (src/db.ts `FACTOR_COUNTS`), and `security.factor_added` goes to the outbox with it, so
 * notification-service texts the cancel link (D-096 item 3). A freeze cancels it.
 * `cancelFactor`: the `factor_cancel` link (72 hours) cancels every factor that does not count yet
 * and voids live tickets.
 */

export type FactorPageDeps = PinDeps & PasskeyDeps & { emails?: EmailStore };

export async function startFactorAdd(
  deps: FactorPageDeps,
  input: unknown,
  correlationId: string,
): Promise<{ registrationTicket: string; registrationExpiresAt: string }> {
  const parsed = authSecurityMethods.startFactorAdd.input.safeParse(input);
  if (!parsed.success) throw refuse("VALIDATION_FAILED");
  const hasher = hasherOf(deps);
  if (deps.webauthn === undefined || deps.emails === undefined) {
    throw invariant("UNAVAILABLE", "factor page: no relying party or email store");
  }
  const link = await liveLink(deps, parsed.data.token, ["factor"]);
  const userId = link.userId;
  if (link.otpVerifiedAt === undefined) throw refuse("OTP_REQUIRED");
  await refuseIfHeld(deps, userId);
  // A first factor only: changing one that counts needs that factor (3c).
  if (
    (await hasCountingPasskey(deps, userId)) ||
    (await deps.emails.countingEmail(userId)) !== undefined
  ) {
    throw refuse("FORBIDDEN");
  }
  // A reported SIM change or port refuses it (support instead); a lookup that cannot answer does
  // not (D-081 C19: the PIN, the 72 hours and the cancel text protect it then).
  if ((await deps.resetChecks.simChange(userId)) === "changed") throw refuse("FORBIDDEN");

  // shortcut: two pages opened at once can pass the 3-per-7-days count together (one extra);
  // upgrade with a per-person lock if it matters.
  const outcome = await deps.pinStore.transaction(async (tx): Promise<Refusal | undefined> => {
    const pin = await tx.pinForUpdate(userId);
    if (pin === undefined) return "FORBIDDEN";
    if (pin.lockedAt !== undefined) return "PIN_LOCKED";
    // Again under the PIN row's lock: a freeze or block that landed after refuseIfHeld.
    if (
      pin.resetRequiredAt !== undefined ||
      (await tx.activeBlocks(userId, REGISTRATION_HELD)).length > 0
    ) {
      return "FORBIDDEN";
    }
    if (await tx.factorPagesLimited(userId)) return "RATE_LIMITED";
    if (!(await hasher.verify(pin.pinHash, pin.pepperVersion, parsed.data.pin))) {
      return recordWrongPin(tx, deps, userId, correlationId);
    }
    if ((await tx.useLink(link.id)) === undefined) return "LINK_USED";
    await tx.recordSuccess(userId, false);
    return undefined;
  });
  if (outcome !== undefined) throw refuse(outcome);
  const ticket = await issueRegistrationTicket(deps, userId, link.id);
  if (ticket === undefined) throw invariant("UNAVAILABLE", "factor page: no ticket");
  return ticket;
}

export async function cancelFactor(deps: FactorPageDeps, input: unknown): Promise<{ ok: true }> {
  const parsed = authSecurityMethods.cancelFactor.input.safeParse(input);
  if (!parsed.success) throw refuse("VALIDATION_FAILED");
  const link = await liveLink(deps, parsed.data.token, ["factor_cancel"]);
  // The link is not used: cancelling again is harmless, and the same page's freeze still needs it.
  await deps.pinStore.transaction(async (tx) => {
    await tx.voidPasskeyTickets(link.userId);
    await tx.cancelPendingFactors(link.userId, "customer");
  });
  return { ok: true };
}
