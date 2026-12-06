import { authSecurityMethods } from "@heydovo/contracts";
import type { BlockKind } from "@heydovo/contracts";
import type { z } from "zod";

import { sha256Hex } from "./links";
import { base64Url } from "./lib/bytes";
import { hasherOf, liveLink, recordWrongPin } from "./pins";
import type { PinDeps } from "./pins";
import type { PinTx } from "./pin-store";
import { invariant, refuse } from "./refuse";

/**
 * The Vault page's PIN and its one-time passes (D-156 items 3, 6, 9 to 13; docs/ALGORITHMS.md §6 to
 * §8; docs/design/vault-and-points.md). services/auth-security-service/CLAUDE.md, "D-156".
 *
 * `verifyVaultPin` (SecurePagesApi, a `vault` link): the PIN once to open the Vault and again for
 * each change. No key: every try is checked in full and a wrong one counts toward §7's lock, a
 * repeat included (item 9). In one transaction with the PIN row locked, as `verifyPin`: LOCKED and
 * RESET_REQUIRED refuse every action (item 6: the Vault stays closed until the reset), and so do a
 * SIM-change block and a long-inactive reset still waiting for support (BLOCKED, item 15: opening
 * would show the answers to support's identity check); for a change the read-only Vault (a freeze,
 * those two, the 24 hours after a reset: the post-reset cap; item 14) refuses with ACCOUNT_FROZEN,
 * BLOCKED or PIN_RESET_HOLD; all before any hash. A
 * wrong PIN counts toward the lock and is also kept on the link, so a right PIN anywhere leaves it
 * in the count until the link expires (item 10) and a PIN reset clears it (item 13). A right PIN
 * never uses the link (it lives its 15 minutes, D-091 item 2): it mints a pass for that one action
 * and card, 32 random bytes, 5 minutes, only its SHA-256 kept. Not a spend: no approval, no
 * `pin.verified`, `last_spend_at` untouched.
 *
 * `redeemVaultPass` (WalletApi): yes once, bound to the user, the action and the card; a retry with
 * the same key answers again within the pass's 5 minutes; anything else is APPROVAL_INVALID. Refused
 * for every action once the PIN is LOCKED or RESET_REQUIRED or the Vault is closed by a SIM-change
 * block or a long-inactive reset, and for a change while the Vault is read-only (src/db.ts
 * VAULT_REDEEMABLE). A PIN reset voids every live pass (item 11,
 * src/pins.ts `pinReplacedIn`).
 *
 * `getVaultChangeState` (WalletApi): the card-saving webhook's read (item 12).
 */

/** A Vault pass lives 5 minutes (D-156 item 3). */
export const VAULT_PASS_MINUTES = 5;

/**
 * How far before `since` a PIN reset still counts for `getVaultChangeState` (the final review's
 * L1). A reset's `reset_at` is its transaction's start, taken before the slow PIN hashing, and the
 * wallet takes `since` by its own clock, which may run ahead of the database's; so a reset that
 * raced the add_card pass's redemption can be stamped a little before `since`. Counting it refuses
 * no real setup: the post-reset cap keeps the Vault read-only after any reset, for at least an hour
 * (`pinResetCooldownHours`, 1 to 168, 24 by default), so no add_card pass is redeemed then.
 * 5 minutes covers the hashing, the commit and any clock gap.
 */
export const RESET_RACE_MS = 5 * 60_000;

/**
 * The blocks during which the Vault is read-only (D-089 readings, D-156 item 14), with their
 * refusals: `inactive_reset` (a reset after 90+ days, waiting for support's identity check, with no
 * end) is one, as the rest of this service treats it like a SIM-change block. Kept in step with
 * src/db.ts VAULT_REDEEMABLE.
 */
const READ_ONLY: readonly (readonly [
  BlockKind,
  "ACCOUNT_FROZEN" | "BLOCKED" | "PIN_RESET_HOLD",
])[] = [
  ["frozen", "ACCOUNT_FROZEN"],
  ["sim_change", "BLOCKED"],
  ["inactive_reset", "BLOCKED"],
  ["post_reset_cap", "PIN_RESET_HOLD"],
];
export const VAULT_READ_ONLY_KINDS: readonly BlockKind[] = READ_ONLY.map(([kind]) => kind);
/**
 * The blocks during which the Vault stays closed, opening included (D-156 item 15): its cards'
 * last 4 and expiry month are the likely answers to support's identity check (D-091 item 1: the
 * card that paid the latest completed order), which lifts a SIM-change block early and ends the
 * long-inactive wait. Refused with BLOCKED.
 */
export const VAULT_CLOSED_KINDS: readonly BlockKind[] = ["sim_change", "inactive_reset"];

/** Why a change is refused right now, or undefined when the Vault may change. */
async function readOnlyRefusal(
  tx: PinTx,
  userId: string,
): Promise<"ACCOUNT_FROZEN" | "BLOCKED" | "PIN_RESET_HOLD" | undefined> {
  const active = new Set((await tx.activeBlocks(userId, VAULT_READ_ONLY_KINDS)).map((b) => b.kind));
  return READ_ONLY.find(([kind]) => active.has(kind))?.[1];
}

const VerifyInput = authSecurityMethods.verifyVaultPin.input;
const VerifyOutput = authSecurityMethods.verifyVaultPin.output;
const RedeemInput = authSecurityMethods.redeemVaultPass.input;
const ChangeStateInput = authSecurityMethods.getVaultChangeState.input;

type Refusal = Parameters<typeof refuse>[0];

export async function verifyVaultPin(
  deps: PinDeps,
  input: unknown,
  correlationId: string,
): Promise<z.output<typeof VerifyOutput>> {
  const parsed = VerifyInput.safeParse(input);
  if (!parsed.success) throw refuse("VALIDATION_FAILED");
  const hasher = hasherOf(deps);
  const { token, pin: typed, action, cardId } = parsed.data;
  // A `vault` link needs no one-time code (D-156 item 16, docs/AUTH.md §2): the Vault is not a
  // spend, and `createSecureLink` never marks one as needing it. Its right PIN is activity.
  const link = await liveLink(deps, token, ["vault"]);

  const outcome = await deps.pinStore.transaction(
    async (tx): Promise<{ refused: Refusal } | { vaultPass: string; expiresAt: Date }> => {
      const pin = await tx.pinForUpdate(link.userId);
      if (pin === undefined) throw invariant("LINK_INVALID", "vault link for a user with no PIN");
      // Every refusal that needs no PIN comes before the hash (D-082 item 2).
      if (pin.lockedAt !== undefined) return { refused: "PIN_LOCKED" };
      if (pin.resetRequiredAt !== undefined) return { refused: "PIN_RESET_REQUIRED" };
      if (action === "open") {
        if ((await tx.activeBlocks(pin.userId, VAULT_CLOSED_KINDS)).length > 0) {
          return { refused: "BLOCKED" };
        }
      } else {
        const readOnly = await readOnlyRefusal(tx, pin.userId);
        if (readOnly !== undefined) return { refused: readOnly };
      }

      if (!(await hasher.verify(pin.pinHash, pin.pepperVersion, typed))) {
        // Kept on the link too, so a right PIN leaves it in the count until the link expires.
        await tx.countVaultWrongPin(link.id);
        return { refused: await recordWrongPin(tx, deps, pin.userId, correlationId) };
      }

      await tx.recordSuccess(pin.userId, false);
      if (pin.pepperVersion !== hasher.currentVersion) {
        const next = await hasher.hash(typed);
        await tx.rehash(pin.userId, next.phc, next.pepperVersion, pin.pepperVersion);
      }
      const vaultPass = base64Url(crypto.getRandomValues(new Uint8Array(32)));
      const { expiresAt } = await tx.insertVaultPass({
        id: crypto.randomUUID(),
        passHash: await sha256Hex(vaultPass),
        linkId: link.id,
        userId: pin.userId,
        action,
        cardId,
        validMinutes: VAULT_PASS_MINUTES,
      });
      return { vaultPass, expiresAt };
    },
  );
  if ("refused" in outcome) throw refuse(outcome.refused);
  const output = VerifyOutput.safeParse({
    vaultPass: outcome.vaultPass,
    expiresAt: outcome.expiresAt.toISOString(),
  });
  if (!output.success) throw invariant("INTERNAL_ERROR", "output fails the contract");
  return output.data;
}

/** One answer for every reason a pass does not redeem (APPROVAL_INVALID). Needs no pepper. */
export async function redeemVaultPass(
  deps: Pick<PinDeps, "pinStore">,
  input: unknown,
): Promise<{ approved: true }> {
  const parsed = RedeemInput.safeParse(input);
  if (!parsed.success) throw refuse("VALIDATION_FAILED");
  const { vaultPass, bound, idempotencyKey } = parsed.data;
  const ok = await deps.pinStore.redeemVaultPass(
    await sha256Hex(vaultPass),
    { userId: bound.userId, action: bound.action, cardId: bound.cardId },
    idempotencyKey,
  );
  if (!ok) throw refuse("APPROVAL_INVALID");
  return { approved: true };
}

/**
 * Whether the person's Vault may still change (D-156 item 12 and readings): not while it is
 * read-only right now, nor while the PIN is LOCKED or RESET_REQUIRED, nor once the PIN was reset at
 * or after `since` (the setup's start, taken before the wallet redeems its pass, so a reset in the
 * same instant counts; a reset stamped up to `RESET_RACE_MS` before it counts too), nor with no
 * PIN at all. The blocks are read for the PIN row's own id, never
 * the input's text: the blocks keep it lower-case and the uuid lookup ignores case. A freeze or
 * SIM-change block set and lifted after `since` does not count yet (docs/PENDING.md, the owner's
 * open question). [CONFIRM when built] the voluntary PIN change and the PIN switched on by support
 * after an identity check must call `pinReplacedIn` and mark the PIN's row as a reset does
 * (`reset_at`, or a column of its own read here), or this read and item 11 miss them.
 */
export async function getVaultChangeState(
  deps: Pick<PinDeps, "pinStore">,
  input: unknown,
): Promise<{ mayChange: boolean }> {
  const parsed = ChangeStateInput.safeParse(input);
  if (!parsed.success) throw refuse("VALIDATION_FAILED");
  const { userId, since } = parsed.data;
  const pin = await deps.pinStore.findPin(userId);
  if (pin === undefined) return { mayChange: false };
  if (pin.lockedAt !== undefined || pin.resetRequiredAt !== undefined) return { mayChange: false };
  if (
    pin.resetAt !== undefined &&
    pin.resetAt.getTime() >= new Date(since).getTime() - RESET_RACE_MS
  ) {
    return { mayChange: false };
  }
  const readOnly = await deps.pinStore.transaction((tx) => readOnlyRefusal(tx, pin.userId), "read");
  return { mayChange: readOnly === undefined };
}
