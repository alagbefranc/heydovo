import { createHandlers } from "../src/handlers";
import type { Splits } from "../src/ledger";
import type { AuthSecurity, Deps } from "../src/deps";
import { uuidv7 } from "../src/lib/ids";
import { createLogger } from "../src/lib/logger";
import { refuse } from "../src/refuse";
import { fakeStripe } from "./fake-stripe";
import { memoryStore } from "./memory-store";

export const NOW = Date.parse("2026-12-03T12:00:00.000Z");
let keyN = 0;
export const key = () => `key-${String(++keyN).padStart(8, "0")}-${uuidv7().slice(0, 8)}`;
export const meta = () => ({ correlationId: uuidv7() });

/** A 22-character approval id, as auth-security makes them (128 random bits, base64url). */
export const approvalId = () => {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
};

interface Approval {
  bound: string;
  redeemedWith?: string;
  expired?: boolean;
}

/**
 * auth-security's WalletApi as its contract and docs/ALGORITHMS.md §8, §20 describe it: an
 * approval says yes once, only for exactly what it is bound to, and a retry with the same key gets
 * the same yes; staff approvals need two different approvers above $100.
 */
export function fakeAuth() {
  const approvals = new Map<string, Approval>();
  const staff = new Map<string, { staffId: string; bound: string; redeemedWith?: string }>();
  const calls: string[] = [];
  let down = false;
  const auth: AuthSecurity = {
    redeemApproval: (input) =>
      Promise.resolve().then(() => {
        calls.push("redeemApproval");
        if (down) throw refuse("UNAVAILABLE");
        const a = approvals.get(input.approvalId);
        const bound = JSON.stringify(input.bound);
        if (a === undefined || a.expired === true || a.bound !== bound)
          throw refuse("APPROVAL_INVALID");
        if (a.redeemedWith !== undefined && a.redeemedWith !== input.idempotencyKey)
          throw refuse("APPROVAL_INVALID");
        a.redeemedWith = input.idempotencyKey;
      }),
    redeemStaffApprovals: (input) =>
      Promise.resolve().then(() => {
        calls.push("redeemStaffApprovals");
        if (down) throw refuse("UNAVAILABLE");
        const bound = JSON.stringify(input.bound);
        const people = new Set<string>();
        for (const id of input.approvalIds) {
          const s = staff.get(id);
          if (s?.bound !== bound) throw refuse("APPROVAL_INVALID");
          if (s.redeemedWith !== undefined && s.redeemedWith !== input.idempotencyKey)
            throw refuse("APPROVAL_INVALID");
          people.add(s.staffId);
        }
        if (people.size !== input.approvalIds.length) throw refuse("APPROVAL_INVALID");
        const needsTwo =
          input.bound.action === "chargeback_evidence" || (input.bound.amountCents ?? 0) > 10_000;
        if (needsTwo && people.size < 2) throw refuse("STAFF_APPROVAL_REQUIRED");
        for (const id of input.approvalIds) {
          const s = staff.get(id);
          if (s !== undefined) s.redeemedWith = input.idempotencyKey;
        }
      }),
    // pay_link links (D-152) are minted by auth-security's real Worker (test/integration) only.
    createPayLink: () => Promise.reject(refuse("UNAVAILABLE")),
  };
  return {
    auth,
    calls,
    approve(
      bound: { userId: string; refType: "order" | "booking"; refId: string; amountCents: number },
      options: { expired?: boolean } = {},
    ) {
      const id = approvalId();
      approvals.set(id, {
        bound: JSON.stringify(bound),
        ...(options.expired === true ? { expired: true } : {}),
      });
      return id;
    },
    staffApprove(
      staffId: string,
      bound: {
        action: "refund" | "chargeback_evidence";
        refType: "order" | "booking" | "chargeback";
        refId: string;
        amountCents?: number;
      },
    ) {
      const id = approvalId();
      staff.set(id, { staffId, bound: JSON.stringify(bound) });
      return id;
    },
    setDown(value: boolean) {
      down = value;
    },
  };
}

export function harness(
  options: { livemode?: boolean; payoutEmail?: (vendorId: string) => Promise<string> } = {},
) {
  const db = memoryStore();
  const stripe = fakeStripe();
  const auth = fakeAuth();
  let now = NOW;
  const lines: string[] = [];
  const deps: Deps = {
    store: db.store,
    stripe: stripe.stripe,
    auth: auth.auth,
    now: () => now,
    logger: (correlationId) =>
      createLogger({
        service: "wallet-payments-service",
        correlationId,
        sink: (l) => lines.push(l),
      }),
    urls: { securePages: "https://heydovo.com", vendorPortal: "https://vendors.heydovo.com" },
    payLinkMode: "checkout",
    livemode: options.livemode ?? false,
    ...(options.payoutEmail === undefined ? {} : { payoutEmail: options.payoutEmail }),
  };
  const h = createHandlers(deps);
  return {
    db,
    stripe,
    auth,
    deps,
    h,
    logs: lines,
    advance(ms: number) {
      now += ms;
    },
    now: () => now,
  };
}

export type Harness = ReturnType<typeof harness>;

export const USER = "0193a000-0000-7000-8000-000000000101";
export const OTHER_USER = "0193a000-0000-7000-8000-000000000102";
export const VENDOR = "0193a000-0000-7000-8000-000000000201";
export const CARD = "0193a000-0000-7000-8000-000000000301";

/** Gives the user a saved default card in the Vault. */
export function withCard(t: Harness, userId = USER, cardId = CARD) {
  t.db.seed.card(
    {
      id: cardId,
      userId,
      paymentMethodId: `pm_fake${cardId.slice(-8)}`,
      brand: "visa",
      last4: "4242",
      expMonth: 8,
      expYear: 2028,
      isDefault: true,
      createdAt: new Date(NOW - 1000),
    },
    `cus_fake${userId.slice(-8)}`,
  );
}

/** A $40 grocery order delivered, $7.99 courier shown and booked. Card total 5182. */
export function splits(over: Partial<Splits> = {}): Splits {
  return {
    vendorId: VENDOR,
    itemsSubtotalCents: 4000,
    vendorCollectedTaxCents: 0,
    platformRemittedItemsTaxCents: 0,
    commissionBps: 500,
    commissionCents: 200,
    serviceFeeCents: 250,
    feesTaxCents: 133,
    deliveryFeeShownCents: 799,
    deliveryBookedFeeCents: 799,
    deliveryProvider: "uber_direct",
    ...over,
  };
}

/** Places a PIN-approved card hold for `amountCents` on a fresh order. */
export async function placeHold(
  t: Harness,
  options: {
    amountCents?: number;
    refType?: "order" | "booking";
    refId?: string;
    pointsUsed?: number;
    part?: "order" | "delivery_extra";
  } = {},
) {
  const refId = options.refId ?? uuidv7();
  const refType = options.refType ?? "order";
  const amountCents = options.amountCents ?? 5182;
  const approval = t.auth.approve({ userId: USER, refType, refId, amountCents });
  const out = (await t.h.hold(
    {
      userId: USER,
      refType,
      refId,
      amountCents,
      approvalId: approval,
      ...(options.part === undefined ? {} : { part: options.part }),
      ...(options.pointsUsed === undefined ? {} : { pointsUsed: options.pointsUsed }),
      idempotencyKey: key(),
    },
    meta(),
  )) as { holdId: string };
  return { holdId: out.holdId, refId, refType, amountCents };
}
