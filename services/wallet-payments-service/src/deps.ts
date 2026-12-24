import type { Envelope, EventDef, StaffApprovalAction, VaultAction } from "@heydovo/contracts";
import { buildEnvelope } from "@heydovo/sdk";
import type { z } from "zod";

import { hex } from "./lib/bytes";
import type { Logger } from "./lib/logger";
import { refuse } from "./refuse";
import type { Stripe } from "./stripe";
import type { Actor, Store, Tx } from "./store";

/**
 * auth-security's WalletApi (src/auth-security.ts over the binding; fakes in tests). Each answers
 * yes once, or throws a refusal: APPROVAL_INVALID, STAFF_APPROVAL_REQUIRED, or UNAVAILABLE when it
 * cannot answer. Nothing moves without a yes (docs/ALGORITHMS.md §8, §20).
 */
export interface AuthSecurity {
  redeemApproval(
    input: {
      approvalId: string;
      /**
       * What the PIN approved, the card chosen on the approve page and the points included: both
       * are bound both ways (D-156 item 5), so each is passed exactly as the hold received it.
       */
      bound: {
        userId: string;
        refType: "order" | "booking";
        refId: string;
        amountCents: number;
        savedCardId?: string | undefined;
        pointsUsed?: number | undefined;
      };
      idempotencyKey: string;
    },
    correlationId: string,
  ): Promise<void>;
  /**
   * The Vault page's one-time pass (D-156 item 3), redeemed before anything is shown or changed:
   * yes once for its user, action and card, or APPROVAL_INVALID. The key is the wallet's own, one
   * per call, so only the wallet's retry of that one redemption answers yes again.
   */
  redeemVaultPass(
    input: {
      vaultPass: string;
      bound: { userId: string; action: VaultAction; cardId?: string | undefined };
      idempotencyKey: string;
    },
    correlationId: string,
  ): Promise<void>;
  /**
   * May the person's Vault still change (D-156 item 12, `getVaultChangeState`)? `since` is when the
   * card's setup began. A failure throws UNAVAILABLE: the card-saving webhook then answers 500.
   */
  vaultMayChange(input: { userId: string; since: string }, correlationId: string): Promise<boolean>;
  /**
   * The `vault` secure link agent-orchestrator asks for (D-156 item 2): 15 minutes. Refusals
   * PIN_LOCKED, PIN_RESET_REQUIRED, NOT_FOUND (no PIN) and RATE_LIMITED (auth-security's cap on
   * links texted on words nobody verified, D-081 C13) pass on; the URL carries the link token and
   * is never logged or stored.
   */
  createVaultLink(
    input: { userId: string; idempotencyKey: string },
    correlationId: string,
  ): Promise<{ url: string; expiresAt: Date }>;
  redeemStaffApprovals(
    input: {
      approvalIds: string[];
      bound: {
        action: z.infer<typeof StaffApprovalAction>;
        refType: "order" | "booking" | "chargeback";
        refId: string;
        amountCents?: number;
      };
      idempotencyKey: string;
    },
    correlationId: string,
  ): Promise<void>;
  /**
   * A `pay_link` secure link for a payment link (D-152, §8): bound to the customer, the ref, the
   * amount and the summary they said YES to; 30 minutes. The URL carries the link token: it goes
   * back to order-booking to be texted, and is never logged.
   */
  createPayLink(
    input: {
      userId: string;
      refType: "order" | "booking";
      refId: string;
      amountCents: number;
      summaryHash?: string | undefined;
      idempotencyKey: string;
    },
    correlationId: string,
  ): Promise<{ url: string; expiresAt: Date }>;
}

/** How a payment link is paid (PAY_LINK_MODE, D-152): Stripe Checkout, or our page's card form. */
export type PayLinkMode = "checkout" | "embedded";

export interface Urls {
  /** The secure pages' origin: where Checkout returns the customer (step 14 names the pages). */
  securePages: string;
  /** The vendor portal's origin: where Connect onboarding returns the owner (step 18). */
  vendorPortal: string;
}

export interface Deps {
  store: Store;
  stripe: Stripe;
  auth: AuthSecurity;
  now: () => number;
  logger: (correlationId: string) => Logger;
  urls: Urls;
  payLinkMode: PayLinkMode;
  /** Whether a store's owner may set up their payout account (PAYOUT_SETUP_ENABLED, D-248). */
  payoutSetup: boolean;
  /** `prod` takes only live Stripe events; every other environment only test-mode ones. */
  livemode: boolean;
  /**
   * The store owner's confirmed email for their payout account, from vendor-service
   * (src/vendor-service.ts): given to Stripe only, never logged or stored. Throws FORBIDDEN for a
   * store vendor-service has as rejected or closed, UNAVAILABLE when it has no answer.
   */
  payoutEmail: (vendorId: string, correlationId: string) => Promise<string>;
  /**
   * The timezone the store's days and months are cut in, from vendor-service (src/vendor-service.ts):
   * its first location's. Throws UNAVAILABLE when vendor-service has no answer.
   */
  vendorTimezone: (vendorId: string, correlationId: string) => Promise<string>;
}

export const SYSTEM: Actor = { kind: "system" };

/** For logs: an error's name and Postgres' code, never its message (it can quote a row). */
export const errorType = (error: unknown): string =>
  error instanceof Error ? error.name : typeof error;
export const sqlState = (error: unknown): string | undefined => {
  if (error === null || typeof error !== "object") return undefined;
  const code = (error as Record<string, unknown>)["code"];
  return typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? code : undefined;
};

/** Writes an event to the outbox in the transaction that made the change. */
export async function emit<Type extends string, Data extends z.ZodType>(
  tx: Tx,
  now: () => number,
  def: EventDef<Type, Data>,
  event: {
    data: z.input<Data>;
    correlationId: string;
    idempotencyKey: string;
    actor?: Envelope["actor"];
  },
): Promise<void> {
  await tx.writeEvent(
    buildEnvelope(def, { ...event, actor: event.actor ?? { kind: "system" } }, now),
  );
}

/** SHA-256 hex of a text. */
export async function sha256(text: string): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

/**
 * A UUID derived from a seed: the same seed always gives the same id, so a retry under the same
 * idempotency key names the same hold, refund or payout, and Stripe's own idempotency keys built
 * from it match too. Shaped as version 7 because packages/contracts' `Uuid` is UUIDv7; its time
 * field is hash bits, not a time, so these ids do not sort by creation (nothing here relies on it).
 */
export async function stableId(seed: string): Promise<string> {
  const h = await sha256(seed);
  const variant = ((parseInt(h.slice(16, 17), 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-7${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** SHA-256 of the input without its key, keys sorted, so a retry is recognised field for field. */
export async function requestHash(input: Record<string, unknown>): Promise<string> {
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonical);
    if (value !== null && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value)
          .filter(([key]) => key !== "idempotencyKey")
          .sort(([a], [b]) => (a < b ? -1 : 1))
          .map(([key, inner]) => [key, canonical(inner)]),
      );
    }
    return value;
  };
  return sha256(JSON.stringify(canonical(input)));
}

/**
 * A keyed write (golden rule 9): a retry with the same key and the same input answers what the
 * first answered and changes nothing, without asking auth-security or Stripe again (PENDING: a
 * redeemed approval can answer no to a retry after a freeze, so the wallet consults its own record
 * first); the same key with another input is IDEMPOTENCY_KEY_REUSED. `prepare` runs outside any
 * transaction (auth-security, Stripe) only when the key is new; `work` runs in the transaction
 * that records the answer, under a lock on the key. A refusal records nothing.
 */
export async function keyedWrite<P, T>(
  deps: Pick<Deps, "store">,
  options: {
    method: string;
    input: Record<string, unknown> & { idempotencyKey: string };
    prepare?: () => Promise<P>;
    work: (tx: Tx, prepared: P) => Promise<T>;
  },
): Promise<T> {
  const { method, input } = options;
  const hash = await requestHash(input);
  const replay = (prior: { requestHash: string; response: unknown } | undefined) => {
    if (prior === undefined) return undefined;
    if (prior.requestHash !== hash) throw refuse("IDEMPOTENCY_KEY_REUSED");
    return { response: prior.response as T };
  };
  const first = replay(await deps.store.tx(SYSTEM, (tx) => tx.keyed(method, input.idempotencyKey)));
  if (first !== undefined) return first.response;
  const prepared = (options.prepare === undefined ? undefined : await options.prepare()) as P;
  return deps.store.tx(
    SYSTEM,
    async (tx) => {
      await tx.lockKey(method, input.idempotencyKey);
      const again = replay(await tx.keyed(method, input.idempotencyKey));
      if (again !== undefined) return again.response;
      const response = await options.work(tx, prepared);
      await tx.putKeyed(method, input.idempotencyKey, {
        requestHash: hash,
        response: JSON.parse(JSON.stringify(response)) as unknown,
      });
      return response;
    },
    "write",
  );
}

/** Ms in a day. */
export const DAY_MS = 86_400_000;
