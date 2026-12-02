import { authSecurityMethods } from "@heydovo/contracts";
import type { BlockKind } from "@heydovo/contracts";
import type { z } from "zod";

import { invariant, refuse } from "./refuse";
import { verifyStaffSession } from "./sessions";
import type { SessionDeps } from "./sessions";
import type { BlockRow } from "./store";

/**
 * `listBlocks` (docs/ALGORITHMS.md §18): read only, for the admin portal. The staff session goes
 * from the portal straight here (`staffJwt`) and is checked as `verifyStaffSession` checks it (the
 * live-session check and the idle limit included); every
 * staff role may read (the contract's route). The newest 50 blocks on the subject, lifted and ended
 * ones included, newest first.
 * - `liftable`: false for the PIN-reset cooldown (`post_reset_cap`), which nobody can lift, for
 *   LOCKED and RESET_REQUIRED, which only the owner's PIN reset ends (§18), and for a block that is
 *   no longer active (already lifted, or past its `until`).
 * - `needsSecondApproval`, for an active block (§18, "Lifting a block"): a SIM-change block before
 *   its 72 hours, and any freeze. A fraud freeze set by staff needs a second staff member only with
 *   open fraud or chargeback flags, and the owner's own "That wasn't me" freeze has its own rule;
 *   telling them apart needs the freeze's cause, which a later migration adds with `freeze` and
 *   `liftBlock`. Until then every active freeze answers true: the safe reading.
 */

const listBlocksDef = authSecurityMethods.listBlocks;
const MAX_BLOCKS = 50;

const SECOND_APPROVAL: ReadonlySet<BlockKind> = new Set<BlockKind>(["sim_change", "frozen"]);
const NEVER_LIFTABLE: ReadonlySet<BlockKind> = new Set<BlockKind>([
  "post_reset_cap",
  "locked",
  "reset_required",
]);

function isActive(block: BlockRow, now: number): boolean {
  if (block.liftedAt !== undefined) return false;
  return block.until === undefined || block.until.getTime() > now;
}

export async function listBlocks(
  deps: SessionDeps,
  input: unknown,
  correlationId: string,
): Promise<z.output<typeof listBlocksDef.output>> {
  const parsed = listBlocksDef.input.safeParse(input);
  if (!parsed.success) throw refuse("VALIDATION_FAILED");
  await verifyStaffSession(deps, { jwt: parsed.data.staffJwt }, correlationId);

  const { subject } = parsed.data;
  const rows =
    subject.type === "user"
      ? await deps.store.listBlocks("user", subject.userId.toLowerCase(), MAX_BLOCKS)
      : await deps.store.listBlocks("staff_phone", subject.phoneE164, MAX_BLOCKS);
  const now = deps.now();

  const output = listBlocksDef.output.safeParse({
    blocks: rows.slice(0, MAX_BLOCKS).map((block) => {
      const active = isActive(block, now);
      return {
        blockId: block.id,
        kind: block.kind,
        setAt: block.setAt.toISOString(),
        ...(block.until === undefined ? {} : { until: block.until.toISOString() }),
        ...(block.liftedAt === undefined ? {} : { liftedAt: block.liftedAt.toISOString() }),
        liftable: active && !NEVER_LIFTABLE.has(block.kind),
        needsSecondApproval: active && SECOND_APPROVAL.has(block.kind),
      };
    }),
  });
  if (!output.success) throw invariant("INTERNAL_ERROR", "output fails the contract");
  return output.data;
}
