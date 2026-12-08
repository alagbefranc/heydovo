import { walletPaymentsMethods } from "@heydovo/contracts";
import { RpcError, RpcOutcomeUnknownError } from "@heydovo/sdk";

import { SYSTEM } from "./deps";
import type { Deps, Key } from "./deps";
import { refuse } from "./refuse";
import type { Tx } from "./store";
import { sha256Hex } from "./summary";

/**
 * D-164, amended 2026-12-07 (the owner: "Fix it now"): only one call at a time mints a link. A link
 * is keyed downstream by its ref, part and summary hash (`<refId>:<part>:pin|link:<hash>`,
 * orders.ts `mintLinks`), whichever confirm key or door the YES came through (the agent's and Meta
 * Muse's are both allowed callers), so the lease is on the link itself: one per `<refId>:<part>:
 * <hash>`, covering the summary's PIN and pay mints, for a first YES and a repeat (review M3). It is
 * a row of the key table (`orders.idempotency`, system only; no migration) under the `mintLease`
 * method, the link's key, the SHA-256 of a random holder as its request hash and `{until}` as its
 * answer, timed on the database's clock. A call that finds another holder's live lease mints
 * nothing and answers UNAVAILABLE (the customer's next yes works); a crashed holder's lease ends at
 * its `until`. So an older mint can never land after a newer one, and a link is answered only by a
 * call that held the lease from before its mint until after it.
 */

/**
 * A mint's one try: auth-security's `createSecureLink` or the wallet's `createPaymentLink`. Passed
 * on every mint (orders.ts `mintLinks`), with `retry: "never"`, so a try that timed out is never
 * followed by another inside the call. Our client stops waiting then; the work it set off may run
 * on downstream, which LEASE_MS covers (below).
 */
export const MINT_TIMEOUT_MS = 10_000;

/*
 * The slowest downstream work one mint can set off, from the code (review M1). Each figure mirrors
 * another service's timeout or code path as of 2026-12-08 and must be revisited when that changes;
 * test/links.test.ts adds them up and checks the mirrored timeouts are still those services' own.
 * Every database transaction on the path is a connect, then begin, set the actor, its statements
 * and commit, each bounded only by its client's timeout: neither the wallet nor auth-security (nor
 * any migration) sets a statement_timeout or lock_timeout, so nothing bounds a transaction whole.
 *
 * A pay link (the wallet's embedded createPaymentLink, its longest path: a new PaymentIntent that
 * replaces an open link), from our lease row:
 *   ours: 3 statements after the row (a first YES's confirm-key and state checks, commit)     15 s
 *   the wallet's keyed read, 1 statement (wallet-payments-service/src/deps.ts:199)            25 s
 *   its prepare, 3 statements (src/links.ts:153-162)                                           35 s
 *   closing the replaced link: closeLink and linkStatus, 1 statement each, then Stripe's
 *     cancel (src/links.ts:88-105)                                                             60 s
 *   the PaymentIntent at Stripe (src/links.ts:208)                                             10 s
 *   its createSecureLink to auth-security (src/auth-security.ts:61, `retry: "never"`: one
 *     try, so no earlier try times out and no backoff)                                          0 s
 *   auth-security's link transaction for that try, 3 statements: lockSubject,
 *     findIssuedLink, rekeyLink or insertLink (auth-security-service/src/secure-links.ts:176)  35 s
 *   total                                                                                     180 s
 * A PIN link (our call straight to auth-security): ours 15 s, then its transaction for a new link,
 *   6 statements: lockSubject, findIssuedLink, pinForUpdate, activeBlocks, spentSince, insertLink
 *   (src/secure-links.ts:176-252, src/pins.ts:196-199), 50 s: 65 s.
 * Not bounded by any code, so not in the sum but covered only by the margin: the time a call spends
 * in transit or queued before the next Worker runs it, and Hyperdrive's own handling. A statement
 * whose client timed out may still run in Postgres, but its transaction cannot commit without its
 * client, so it re-keys nothing after its client gave up. Review M2, closed 2026-12-08: the wallet
 * sends its createSecureLink with retry "never", so no earlier try of its own can re-key a pay link
 * after the wallet answered (the 10.1 s its retry added are gone from the sum).
 */
/** order-booking's own statements: each bounded by its client's timeout (src/db.ts:94). */
export const ORDERS_QUERY_MS = 5_000;
/** The wallet's and auth-security's connection (wallet src/db.ts:80, auth-security src/db.ts:83). */
export const PEER_CONNECT_MS = 5_000;
/** Each of their statements, client side (wallet src/db.ts:81, auth-security src/db.ts:85). */
export const PEER_QUERY_MS = 5_000;
/** The wallet's Stripe call, one try, its body included (wallet src/stripe-fetch.ts:19, :134). */
export const STRIPE_MS = 10_000;
/** The sdk's default write timeout, the wallet's createSecureLink's (packages/sdk/src/rpc/client.ts:127). */
export const SDK_WRITE_MS = 10_000;
/**
 * The sdk's longest backoff before a first retry (packages/sdk/src/rpc/policy.ts:43). With the
 * wallet's one try it adds nothing (test/links.test.ts counts it per earlier try, none now).
 */
export const SDK_FIRST_BACKOFF_MS = 100;
/** The wallet's tries of createSecureLink: one, `retry: "never"` (wallet src/auth-security.ts:61). */
export const WALLET_AUTH_TRIES = 1;
/** For what no code bounds: transit, queueing before a Worker runs, Hyperdrive (above). */
export const LEASE_MARGIN_MS = 30_000;

/**
 * How long a mint lease lasts: the slowest downstream work a mint can set off (180 s, above)
 * plus the margin, rounded up to four minutes. A crash, or a mint whose outcome is unknown, blocks
 * that link's mints for at most this.
 */
export const LEASE_MS = 240_000;

/** The key table's method of a mint lease: letters only (0029's check). */
export const LEASE_METHOD = "mintLease";

/** A link's own key (one lease per ref, part and summary): at most 116 characters (0029: 200). */
export const linkKey = (refId: string, part: "order" | "delivery_extra", hash: string): string =>
  `${refId}:${part}:${hash}`;

export interface LinkLease {
  /** The link's own key (`linkKey`). */
  link: string;
  /**
   * A first YES: the ref must still be waiting for this link's first answer, read after our lease
   * row is written (so another holder's commit is seen); throws its refusal (INVALID_TRANSITION,
   * SUMMARY_CHANGED). A repeat passes none: it re-mints an answered link on purpose.
   */
  first?: (tx: Tx) => Promise<void>;
}

/**
 * Takes the link's lease in one short system transaction, under the link's own advisory lock. A
 * first YES then also requires, in the same transaction and after the row: its confirm key still
 * unanswered (D-164's `unanswered`: another call with the key that answered has its link texted;
 * UNAVAILABLE, so the caller's retry replays it), and the ref still waiting for the link's first
 * answer (`first`): a call under another confirm key that answered and let go has texted its link.
 * Any refusal rolls the row back. Another holder's live lease: UNAVAILABLE.
 */
async function takeLease(deps: Pick<Deps, "store">, k: Key, lease: LinkLease): Promise<string> {
  const holderHash = await sha256Hex(crypto.randomUUID());
  const taken = await deps.store.tx(
    SYSTEM,
    async (tx) => {
      await tx.lockKey(LEASE_METHOD, lease.link);
      if (!(await tx.takeLease(LEASE_METHOD, lease.link, holderHash, LEASE_MS))) return false;
      if (lease.first !== undefined) {
        if ((await tx.keyed(k.method, k.key)) !== undefined) throw refuse("UNAVAILABLE");
        await lease.first(tx);
      }
      return true;
    },
    "write",
  );
  if (!taken) throw refuse("UNAVAILABLE");
  return holderHash;
}

/**
 * Whether a failed mint may still land downstream (D-164 amended; review M4): the sdk's unknown
 * outcome from either service (the one try timed out, the connection broke, a remote INTERNAL_ERROR
 * or a code its contract does not name), or the wallet's UNAVAILABLE, since its own calls to Stripe
 * and auth-security may still be in flight. auth-security's own UNAVAILABLE is an answer: nothing
 * of that try runs on. The mint is the only call to another service made under the lease, so any
 * other failure is a known outcome: a definite refusal (IDEMPOTENCY_KEY_REUSED, LINK_EXPIRED, the
 * PIN codes), our own refusal (INVALID_TRANSITION, SUMMARY_CHANGED) or a local error.
 */
export const outcomeUnknown = (error: unknown): boolean =>
  error instanceof RpcOutcomeUnknownError ||
  (error instanceof RpcError &&
    error.code === "UNAVAILABLE" &&
    error.methodId === walletPaymentsMethods.createPaymentLink.id);

/** Lets go of the lease; true when it was still ours (nobody took it over meanwhile). */
const release = (deps: Pick<Deps, "store">, link: string, holderHash: string): Promise<boolean> =>
  deps.store.tx(SYSTEM, (tx) => tx.releaseLease(LEASE_METHOD, link, holderHash), "write");

/**
 * Runs a mint (`work`: the mint, and for a first YES the commit of its answer) under the link's
 * lease. After a known outcome (a link answered, a definite refusal, a local error) it lets go at
 * once. After an unknown one (`outcomeUnknown`) it keeps the lease to its `until`, so a mint still
 * in flight downstream can never land after a newer one: the link's mints wait at most LEASE_MS.
 * After a known outcome the call answers only if the lease was still ours when let go; otherwise
 * UNAVAILABLE in place of a link that may be dead. That covers both a lease taken over meanwhile
 * (ours outlived its `until`; the other call's lease is left alone) and a release that failed
 * (review L1: whether the lease was still ours cannot be known, so the answer is not given; a first
 * YES's answer is recorded all the same, and once the lease ends a repeat answers the link).
 */
export async function underLease<T>(
  deps: Pick<Deps, "store">,
  k: Key,
  lease: LinkLease,
  work: () => Promise<T>,
): Promise<T> {
  const holderHash = await takeLease(deps, k, lease);
  let out: T;
  try {
    out = await work();
  } catch (error) {
    if (!outcomeUnknown(error)) await release(deps, lease.link, holderHash).catch(() => false);
    throw error;
  }
  if (!(await release(deps, lease.link, holderHash).catch(() => false))) {
    throw refuse("UNAVAILABLE");
  }
  return out;
}
