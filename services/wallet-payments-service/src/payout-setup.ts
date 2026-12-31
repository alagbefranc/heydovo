import type { Capability, RecipientAccount } from "./stripe";

/**
 * Where a store's payout set-up stands (D-256), from Stripe's own words. `ready` needs every part
 * of it read and saying so: a part Stripe left out, or a word not known here, is `in_review`.
 * `unknown` is never made here: it is Stripe not answering (src/vendors.ts).
 */
export interface PayoutSetup {
  state: "not_started" | "action_needed" | "in_review" | "ready" | "blocked" | "unknown";
  dueBy?: string;
}

/** Statuses that no detail the owner gives would change (`rejected` from Stripe's 2026-09-30 on). */
const REFUSED: ReadonlySet<string> = new Set(["unsupported", "rejected"]);
/** What Stripe's hosted form asks for now; `eventually_due` it does not. */
const DUE: ReadonlySet<string> = new Set(["currently_due", "past_due"]);

const refused = (c: Capability | undefined): boolean =>
  c !== undefined &&
  (REFUSED.has(c.status) || c.codes.some((code) => code.startsWith("rejected_")));

/**
 * Restricted, and Stripe says no more than that. Before its version 2026-09-30, a rejected account
 * is told in these words alone.
 */
const unexplained = (c: Capability | undefined): boolean =>
  c?.status === "restricted" &&
  c.codes.length > 0 &&
  c.codes.every((code) => code === "restricted_other");

export function payoutSetup(account: RecipientAccount): PayoutSetup {
  const { transfers, payouts, requirements, soonest } = account;
  if (account.closed || refused(transfers) || refused(payouts)) return { state: "blocked" };
  if (requirements?.some((r) => r.awaiting === "user" && DUE.has(r.deadline)) === true) {
    // `currently_due` is the strictest there is: nothing is past due, so the date is still true.
    const at = soonest?.status === "currently_due" ? soonest.at : undefined;
    return {
      state: "action_needed",
      ...(at === undefined ? {} : { dueBy: new Date(at).toISOString() }),
    };
  }
  const nothingDue =
    requirements?.every((r) => r.deadline === "eventually_due") === true &&
    (soonest === undefined || soonest.status === "eventually_due");
  if (!nothingDue) return { state: "in_review" };
  if (unexplained(transfers) || unexplained(payouts)) return { state: "blocked" };
  // Asking for transfers asks for bank payouts too: both, unless Stripe reports only the first.
  const canBePaid =
    transfers?.status === "active" && (payouts === undefined || payouts.status === "active");
  return { state: canBePaid ? "ready" : "in_review" };
}
