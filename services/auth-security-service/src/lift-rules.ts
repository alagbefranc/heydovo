import type { BlockKind } from "@heydovo/contracts";

/**
 * Who may lift each block (docs/ALGORITHMS.md §18, "Lifting a block"), shared by `listBlocks` (what
 * the admin portal shows) and `liftBlock` (what is enforced), so the two never disagree.
 * - never: the PIN-reset cooldown (`post_reset_cap`, which nobody can shorten), and LOCKED and
 *   RESET_REQUIRED, which only the owner's PIN reset ends.
 * - `sim_change`: staff may lift it before its 72 hours, after the identity check, with a second
 *   staff member (§18, D-087 item 3). Until staff approvals and the server-recorded identity check
 *   exist (D-087 readings) the Worker's stand-in refuses the second approval, so in practice it
 *   still ends only at its `until`.
 * - `frozen`: two staff members, for every freeze. A "That wasn't me" freeze lifted by staff needs
 *   two (the rule before D-059, [CONFIRM]), a freeze after a chargeback two [CONFIRM], and a fraud
 *   freeze set by staff one, or two with open fraud or chargeback flags (D-059): the fraud freeze
 *   cannot be set yet and the flags are not known here, so two is the safe reading for all.
 * - `inactive_reset`: support, after the identity check (one staff member).
 * - `step_up` and `staff_phone_frozen` (a vendor's phone): one staff member.
 * - `coded_lock`: nothing sets it any more (D-081 C7); one staff member, so a leftover can go.
 * Every lift of a block on a customer needs the identity check passed; on a staff phone it is
 * recorded but not required (§18 names none for those).
 */
export type LiftRule = "never" | "one" | "two";

export function liftRule(kind: BlockKind): LiftRule {
  switch (kind) {
    case "post_reset_cap":
    case "locked":
    case "reset_required":
      return "never";
    case "frozen":
    case "sim_change":
      return "two";
    case "inactive_reset":
    case "step_up":
    case "staff_phone_frozen":
    case "coded_lock":
      return "one";
  }
}
