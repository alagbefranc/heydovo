import { RpcError, RpcOutcomeUnknownError } from "@heydovo/sdk";

import { SYSTEM } from "./deps";
import type { Deps, Key } from "./deps";
import { refuse } from "./refuse";
import { sha256Hex } from "./summary";

/**
 * D-164, amended 2026-12-07 (the owner: "Fix it now"): only one call at a time mints a link for a
 * confirm key. Every mint (a first YES's and a repeat's) runs under a short lease on the key: a row
 * of the key table (`orders.idempotency`, system only; no migration) under its own method name
 * (`mintLease` + the confirm method), the same idempotency key, the holder's SHA-256 as its request
 * hash and `{holder, until}` as its answer. A call that finds another holder's live lease mints
 * nothing and answers UNAVAILABLE (the customer's next yes works); a crashed holder's lease ends at
 * its `until`. So an older mint can never land after a newer one, and a link is answered only by a
 * call that held the lease from before its mint until after it.
 */

/**
 * A mint's one try: auth-security's `createSecureLink` or the wallet's `createPaymentLink` (the
 * wallet's own call to auth-security runs inside its call). Passed on every mint (orders.ts
 * `mintLinks`), with `retry: "never"`, so the slowest mint is bounded by this, not by the sdk
 * client's default, and a try that timed out is never followed by another inside the call.
 */
export const MINT_TIMEOUT_MS = 10_000;

/**
 * How long a mint lease lasts. A mint is one try, so the slowest is that try timing out at
 * MINT_TIMEOUT_MS: 10 s. The lease is six times that: it outlasts the mint with as much again to
 * spare for the commits around it and the clock, and after an unknown outcome it leaves the
 * downstream work our client stopped waiting for at least 50 s more (test/links.test.ts computes
 * the worst case from the sdk's own policy and fails unless this is at least twice it). A crash,
 * or a mint whose outcome is unknown, blocks the key's links for at most this.
 */
export const LEASE_MS = 60_000;

/** The key table's method name of a confirm method's lease: letters only (0029's check). */
export const leaseMethod = (method: string): string =>
  `mintLease${method.charAt(0).toUpperCase()}${method.slice(1)}`;

export interface Lease {
  readonly method: string;
  readonly key: string;
  readonly holderHash: string;
}

/**
 * Takes the lease on `k` in one short system transaction, under the key's own advisory lock (the
 * one `claimKey` takes, so it waits for a YES recording its answer). `first`: a first YES, which
 * must also find the key still unanswered: another call with the same key that answered (and let
 * go) has its link texted, and minting again would re-key it and kill the customer's URL (the
 * check D-164 called `unanswered`, now made under the lease, so no answer can land between it and
 * the mint). Another holder's live lease, or an answered key on a first YES: UNAVAILABLE.
 */
async function takeLease(
  deps: Pick<Deps, "store" | "now">,
  k: Key,
  first: boolean,
): Promise<Lease> {
  const holder = crypto.randomUUID();
  const lease = { method: leaseMethod(k.method), key: k.key, holderHash: await sha256Hex(holder) };
  const now = deps.now();
  const taken = await deps.store.tx(
    SYSTEM,
    async (tx) => {
      await tx.lockKey(k.method, k.key);
      if (first && (await tx.keyed(k.method, k.key)) !== undefined) return false;
      return tx.takeLease(
        lease.method,
        lease.key,
        { holder, holderHash: lease.holderHash, until: new Date(now + LEASE_MS) },
        new Date(now),
      );
    },
    "write",
  );
  if (!taken) throw refuse("UNAVAILABLE");
  return lease;
}

/**
 * Whether a failed mint may still land downstream (D-164 amended, the coordinator's reading of
 * "Fix it now"): the sdk's unknown outcome (every try timed out, the connection broke, or the
 * service answered INTERNAL_ERROR or a code its contract does not name), or auth-security's or the
 * wallet's UNAVAILABLE. The mint is the only call to another service made under the lease, so any
 * other failure is a known outcome: a definite refusal (IDEMPOTENCY_KEY_REUSED, LINK_EXPIRED, the
 * PIN codes), our own refusal (INVALID_TRANSITION, SUMMARY_CHANGED) or a local error.
 */
export const outcomeUnknown = (error: unknown): boolean =>
  error instanceof RpcOutcomeUnknownError ||
  (error instanceof RpcError && error.code === "UNAVAILABLE");

/** Lets go of the lease; true when it was still ours (nobody took it over meanwhile). */
const release = (deps: Pick<Deps, "store">, lease: Lease): Promise<boolean> =>
  deps.store.tx(
    SYSTEM,
    (tx) => tx.releaseLease(lease.method, lease.key, lease.holderHash),
    "write",
  );

/**
 * Runs a mint (`work`: the mint, and for a first YES the commit of its answer) under the key's
 * lease. After a known outcome (a link answered, a definite refusal, a local error) it lets go at
 * once. After an unknown one (`outcomeUnknown`) it keeps the lease to its `until`, so a mint still
 * in flight downstream can never land after a newer one: the key's links wait at most LEASE_MS.
 * A lease no longer ours when we let go (ours outlived its `until` and another call took it over,
 * which may have minted after us) answers UNAVAILABLE in place of a link that may be dead; the
 * other call's lease is left alone. A failure to let go is not ours to report: the lease simply
 * ends at its `until`.
 */
export async function underLease<T>(
  deps: Pick<Deps, "store" | "now">,
  k: Key,
  first: boolean,
  work: () => Promise<T>,
): Promise<T> {
  const lease = await takeLease(deps, k, first);
  let out: T;
  try {
    out = await work();
  } catch (error) {
    if (!outcomeUnknown(error)) await release(deps, lease).catch(() => false);
    throw error;
  }
  if (!(await release(deps, lease).catch(() => false))) throw refuse("UNAVAILABLE");
  return out;
}
