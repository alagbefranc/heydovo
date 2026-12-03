import type { BlockKind } from "@heydovo/contracts";

import type { PinRow } from "./pin-store";
import type { BlockRow } from "./store";

/**
 * What a user's wallet approvals may do now (docs/ALGORITHMS.md §7, §18; D-004, D-059, D-060):
 * shared by `getSpendAllowance` and `verifyPin`, so the summary order-booking shows and the check at
 * the PIN agree.
 * - blocked: a Frozen account, a LOCKED or RESET_REQUIRED PIN, an `inactive_reset` block or a
 *   SIM-change block, while active (not lifted, and `until` not passed; no `until` is active).
 * - capped: the PIN-reset cooldown (`post_reset_cap`) while active: `pinResetCooldownCents` in total
 *   while any cooldown block is active, less what was approved since the earliest active one began
 *   (redeemed, or still live; `capWindow`).
 * - otherwise allowed.
 * The SIM-change block's "ends by itself after 72 hours if there are no other risk signals" is read
 * from its `until` alone: the risk signals (review items, chargeback flags) are not built yet, so a
 * block set with an `until` ends then [built with the reset path and §18, D-081 C17].
 */

/** The block kinds the allowance reads. */
export const ALLOWANCE_KINDS: readonly BlockKind[] = [
  "frozen",
  "inactive_reset",
  "sim_change",
  "post_reset_cap",
];

export type Allowance =
  | { walletApprovals: "allowed" }
  | { walletApprovals: "blocked"; blockKind: BlockKind; until: Date | undefined }
  | {
      walletApprovals: "capped";
      blockKind: "post_reset_cap";
      remainingCents: number;
      until: Date | undefined;
      since: Date;
    };

export function isActive(block: BlockRow, now: number): boolean {
  return block.liftedAt === undefined && (block.until === undefined || block.until.getTime() > now);
}

/**
 * The window the post-reset cap counts in, while any cooldown block is active: from the earliest
 * active block's start (D-004: $50 in total, so a second reset never refills the cap while the
 * first still runs) to the latest active block's end (no `until` is open-ended).
 */
export function capWindow(
  blocks: readonly BlockRow[],
  now: number,
): { since: Date; until: Date | undefined } | undefined {
  const caps = blocks.filter((block) => block.kind === "post_reset_cap" && isActive(block, now));
  if (caps.length === 0) return undefined;
  const since = new Date(Math.min(...caps.map((block) => block.setAt.getTime())));
  const open = caps.some((block) => block.until === undefined);
  const until = open
    ? undefined
    : new Date(Math.max(...caps.map((block) => block.until?.getTime() ?? 0)));
  return { since, until };
}

export function allowanceOf(
  pin: Pick<PinRow, "lockedAt" | "resetRequiredAt">,
  blocks: readonly BlockRow[],
  spentInCap: number,
  capCents: number,
  now: number,
): Allowance {
  const active = (kind: BlockKind): BlockRow | undefined =>
    blocks.find((block) => block.kind === kind && isActive(block, now));
  const frozen = active("frozen");
  if (frozen !== undefined)
    return { walletApprovals: "blocked", blockKind: "frozen", until: frozen.until };
  if (pin.lockedAt !== undefined)
    return { walletApprovals: "blocked", blockKind: "locked", until: undefined };
  if (pin.resetRequiredAt !== undefined) {
    return { walletApprovals: "blocked", blockKind: "reset_required", until: undefined };
  }
  for (const kind of ["inactive_reset", "sim_change"] as const) {
    const block = active(kind);
    if (block !== undefined)
      return { walletApprovals: "blocked", blockKind: kind, until: block.until };
  }
  const cap = capWindow(blocks, now);
  if (cap !== undefined) {
    return {
      walletApprovals: "capped",
      blockKind: "post_reset_cap",
      remainingCents: Math.max(0, capCents - spentInCap),
      until: cap.until,
      since: cap.since,
    };
  }
  return { walletApprovals: "allowed" };
}

/**
 * The last PIN activity, for the 90-day rule (AUTH.md §2): the later of when the PIN was set, last
 * reset and last checked right. The one computation `resolveLink` (src/sources.ts) and a reset
 * (src/pins.ts) both use. Orders, bookings and payments by link join it from their events at steps
 * 12 and 13 (D-085 item 5); until then PIN activity only.
 */
export function lastPinActivity(pin: Pick<PinRow, "setAt" | "resetAt" | "lastVerifiedAt">): Date {
  return new Date(
    Math.max(
      pin.setAt.getTime(),
      pin.resetAt?.getTime() ?? Number.NEGATIVE_INFINITY,
      pin.lastVerifiedAt?.getTime() ?? Number.NEGATIVE_INFINITY,
    ),
  );
}
