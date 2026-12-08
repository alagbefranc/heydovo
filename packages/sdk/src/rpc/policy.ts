import type { MethodDef } from "@heydovo/contracts";

/**
 * When a call may be sent again (packages/sdk CLAUDE.md; docs/SYSTEM_DESIGN.md, point 16).
 * - Reads: up to 2 more tries on a timeout, a broken connection or UNAVAILABLE.
 * - Writes with an idempotency key: 1 more try with the same input (same key), except money
 *   commands: no automatic retry by default; their unknown outcomes are resolved by a durable
 *   retry with the same key. A caller may opt in to one same-key retry per call.
 * - Writes made safe by a single-use token, code or approval: never. A second try can count a
 *   wrong PIN or code twice toward a lock-out, or turn a success into LINK_USED or CODE_INCORRECT.
 *   `auth.checkSecretExposure` is one of these.
 * - Counted PIN checks (`verifyVaultPin`, D-156 item 9): never, for the same reason.
 * - A call that says "never": no retry whatever the method (a try that timed out may still land
 *   after a retry was answered; D-164: order-booking's link mints).
 */
export interface RetryPolicy {
  /** How many more times the call may be sent after the first try. */
  readonly retries: number;
}

/** The service whose every write moves or can move money (root CLAUDE.md, golden rule 7). */
const MONEY_SERVICE = "wallet-payments-service";

export type RetryChoice = "default" | "same-key-once" | "never";

export function retryPolicy(def: MethodDef, choice: RetryChoice = "default"): RetryPolicy {
  if (choice === "never") return { retries: 0 };
  if (def.kind === "read") return { retries: 2 };
  if (def.idempotency !== "key") return { retries: 0 };
  if (def.service === MONEY_SERVICE) return { retries: choice === "same-key-once" ? 1 : 0 };
  return { retries: 1 };
}

/** Which failures may be tried again under the policy above. A definite refusal never is, except UNAVAILABLE. */
export type Failure =
  { kind: "timeout" } | { kind: "transport" } | { kind: "remote"; code: string; status: number };

export const isRetryable = (failure: Failure): boolean =>
  failure.kind !== "remote" || failure.code === "UNAVAILABLE";

/** Exponential backoff with full jitter: up to 100 ms, 200 ms, 400 ms… capped at 2 s. */
export function backoffMs(attempt: number, random: () => number): number {
  const ceiling = Math.min(2_000, 100 * 2 ** attempt);
  return Math.floor(random() * ceiling);
}
