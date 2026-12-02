import { authSecurityMethods } from "@heydovo/contracts";
import type { z } from "zod";

import { liftRule, liftView } from "./lift-rules";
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
 * - `liftable` and `needsSecondApproval` follow src/lift-rules.ts, the rule `liftBlock` enforces:
 *   never for the PIN-reset cooldown, LOCKED and RESET_REQUIRED; two staff members for every freeze;
 *   the SIM-change block needs a second approval but is not liftable until the identity check
 *   auth-security records exists (D-087); both false for a block that is no longer active (already
 *   lifted, or past its `until`).
 */

const listBlocksDef = authSecurityMethods.listBlocks;
const MAX_BLOCKS = 50;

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
        // The cause of a freeze is not read here: every freeze cause known today needs two
        // (src/lift-rules.ts), the same answer liftBlock gives.
        ...(active
          ? liftView(liftRule(block.kind))
          : { liftable: false, needsSecondApproval: false }),
      };
    }),
  });
  if (!output.success) throw invariant("INTERNAL_ERROR", "output fails the contract");
  return output.data;
}
