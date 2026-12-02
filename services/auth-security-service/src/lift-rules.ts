import type { BlockKind } from "@heydovo/contracts";

/**
 * Who may lift each block (docs/ALGORITHMS.md §18, "Lifting a block"), shared by `listBlocks` (what
 * the admin portal shows) and `liftBlock` (what is enforced), so the two never disagree.
 * - never: the PIN-reset cooldown (`post_reset_cap`, which nobody can shorten), and LOCKED and
 *   RESET_REQUIRED, which only the owner's PIN reset ends.
 * - `frozen`, by its cause: the owner's own "That wasn't me" lifted by staff, two staff members
 *   (the rule before D-059, [CONFIRM]); a freeze after a chargeback, two [CONFIRM]; a fraud freeze
 *   set by staff, one, or two with open fraud or chargeback flags (D-059). A fraud freeze has no
 *   cause value yet (0009 allows only `not_me`) and this service does not know the flags (it
 *   consumes no `chargeback.*` yet, D-081 A4): unknown flags count as open, so it is two until they
 *   are known. A freeze of unknown cause is two.
 * - `sim_change`: staff may lift it before its 72 hours only after the identity check, with a
 *   second staff member (§18, D-087 item 3), and the check must be one auth-security recorded
 *   itself (D-087 item 2, a contract change built with the check). Until that check exists it is
 *   `identity_check_pending`: a second approval would be needed, and `liftBlock` refuses it
 *   (BLOCK_NOT_LIFTABLE), so it still ends only at its `until` (D-087 readings).
 * - `inactive_reset`: support, after the identity check (one staff member).
 * - `step_up` and `staff_phone_frozen` (a vendor's phone): one staff member.
 * - `coded_lock`: nothing sets it any more (D-081 C7); one staff member, so a leftover can go.
 * Every lift of a block on a customer needs the identity check passed; on a staff phone it is
 * recorded but not required (§18 names none for those).
 */
export type LiftRule = "never" | "one" | "two" | "identity_check_pending";

export function liftRule(
  kind: BlockKind,
  cause?: string,
  /** Open fraud or chargeback flags on the account; undefined while they cannot be known. */
  openRiskFlags?: boolean,
): LiftRule {
  switch (kind) {
    case "post_reset_cap":
    case "locked":
    case "reset_required":
      return "never";
    case "frozen":
      return cause === "fraud" && openRiskFlags === false ? "one" : "two";
    case "sim_change":
      return "identity_check_pending";
    case "inactive_reset":
    case "step_up":
    case "staff_phone_frozen":
    case "coded_lock":
      return "one";
  }
}

/** What `listBlocks` reports for an active block. */
export function liftView(rule: LiftRule): { liftable: boolean; needsSecondApproval: boolean } {
  return {
    liftable: rule === "one" || rule === "two",
    needsSecondApproval: rule === "two" || rule === "identity_check_pending",
  };
}
