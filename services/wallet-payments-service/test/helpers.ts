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

/** An approval's binding, the card and points absent and 0 alike (D-156: bound both ways). */
interface ApprovalBound {
  userId: string;
  refType: "order" | "booking";
  refId: string;
  amountCents: number;
  savedCardId?: string | undefined;
  pointsUsed?: number | undefined;
}
const boundKey = (b: ApprovalBound) =>
  JSON.stringify([
    b.userId,
    b.refType,
    b.refId,
    b.amountCents,
    b.savedCardId ?? null,
    b.pointsUsed ?? 0,
  ]);

/** A Vault pass's binding (D-156): the user, the action and, to remove or make default, the card. */
interface PassBound {
  userId: string;
  action: "open" | "add_card" | "set_default" | "remove_card";
  cardId?: string | undefined;
}
const passKey = (b: PassBound) => JSON.stringify([b.userId, b.action, b.cardId ?? null]);

/** A 43-character one-time pass, as auth-security makes a Vault pass (32 random bytes). */
export const vaultPassValue = () => {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
};

/**
 * auth-security's WalletApi as its contract and docs/ALGORITHMS.md §8, §20 describe it: an
 * approval says yes once, only for exactly what it is bound to, and a retry with the same key gets
 * the same yes; staff approvals need two different approvers above $100; a Vault pass says yes
 * once, only for its user, action and card, and only to the wallet's own retry of that redemption
 * (D-156 item 3); the change read answers what the test sets (D-156 item 12).
 */
export function fakeAuth() {
  const approvals = new Map<string, Approval>();
  const staff = new Map<string, { staffId: string; bound: string; redeemedWith?: string }>();
  const passes = new Map<string, { bound: string; redeemedWith?: string }>();
  /** The keys each Vault redemption was made under, in order. */
  const redeemKeys: string[] = [];
  /** What the webhook asked the change read. */
  const changeQueries: { userId: string; since: string }[] = [];
  const calls: string[] = [];
  let down = false;
  let mayChange: boolean | "down" = true;
  let onRedeem: (() => void) | undefined;
  let onMayChange: (() => void) | undefined;
  /** Holds each change read until this many have arrived (two webhooks racing). */
  let barrier: { size: number; waiting: (() => void)[] } | undefined;
  const auth: AuthSecurity = {
    redeemApproval: (input) =>
      Promise.resolve().then(() => {
        calls.push("redeemApproval");
        if (down) throw refuse("UNAVAILABLE");
        const a = approvals.get(input.approvalId);
        const bound = boundKey(input.bound);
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
    redeemVaultPass: (input) =>
      Promise.resolve().then(() => {
        calls.push("redeemVaultPass");
        onRedeem?.();
        if (down) throw refuse("UNAVAILABLE");
        redeemKeys.push(input.idempotencyKey);
        const p = passes.get(input.vaultPass);
        if (p?.bound !== passKey(input.bound)) throw refuse("APPROVAL_INVALID");
        if (p.redeemedWith !== undefined && p.redeemedWith !== input.idempotencyKey)
          throw refuse("APPROVAL_INVALID");
        p.redeemedWith = input.idempotencyKey;
      }),
    vaultMayChange: async (input) => {
      calls.push("vaultMayChange");
      changeQueries.push(input);
      onMayChange?.();
      const b = barrier;
      if (b !== undefined) {
        await new Promise<void>((resolve) => {
          b.waiting.push(resolve);
          if (b.waiting.length < b.size) return;
          barrier = undefined;
          for (const go of b.waiting) go();
        });
      }
      if (down || mayChange === "down") throw refuse("UNAVAILABLE");
      return mayChange;
    },
    // `vault` links are minted by auth-security's real Worker (test/integration) only.
    createVaultLink: () => Promise.reject(refuse("UNAVAILABLE")),
  };
  return {
    auth,
    calls,
    redeemKeys,
    changeQueries,
    approve(bound: ApprovalBound, options: { expired?: boolean } = {}) {
      const id = approvalId();
      approvals.set(id, {
        bound: boundKey(bound),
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
    /** A pass the Vault page would hold after a right PIN for this action (and card). */
    vaultPass(bound: PassBound) {
      const pass = vaultPassValue();
      passes.set(pass, { bound: passKey(bound) });
      return pass;
    },
    /** What the change read answers from now on: may the Vault change, or auth-security down. */
    setMayChange(value: boolean | "down") {
      mayChange = value;
    },
    /** The next `size` change reads all answer together, once the last of them has asked. */
    holdMayChangeUntil(size: number) {
      barrier = { size, waiting: [] };
    },
    /** Runs at the start of every Vault redemption (to move the clock during one). */
    onRedeem(work: (() => void) | undefined) {
      onRedeem = work;
    },
    /** Runs at the start of every change read (another delivery landing meanwhile). */
    onMayChange(work: (() => void) | undefined) {
      onMayChange = work;
    },
    setDown(value: boolean) {
      down = value;
    },
  };
}

export function harness(
  options: {
    livemode?: boolean;
    /** vendor-service's answer for the owner's email: OWNER_EMAIL unless a test says. */
    payoutEmail?: () => Promise<string>;
    /** vendor-service's answer for the store's zone: America/Toronto unless a test says. */
    vendorTimezone?: () => Promise<string>;
    /** PAYOUT_SETUP_ENABLED: on unless a test says. */
    payoutSetup?: boolean;
  } = {},
) {
  const db = memoryStore();
  const stripe = fakeStripe();
  const auth = fakeAuth();
  let now = NOW;
  const lines: string[] = [];
  const zonesAsked: string[] = [];
  const emailsAsked: string[] = [];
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
    payoutSetup: options.payoutSetup ?? true,
    livemode: options.livemode ?? false,
    vendorTimezone: (vendorId) => {
      zonesAsked.push(vendorId);
      return options.vendorTimezone?.() ?? Promise.resolve("America/Toronto");
    },
    payoutEmail: (vendorId) => {
      emailsAsked.push(vendorId);
      return options.payoutEmail?.() ?? Promise.resolve(OWNER_EMAIL);
    },
  };
  const h = createHandlers(deps);
  return {
    db,
    /** The vendors whose zone was asked of vendor-service, in order. */
    zonesAsked,
    /** The vendors whose owner's email was asked of vendor-service, in order. */
    emailsAsked,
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

/**
 * The period the vendor portal's Home asks for (`weekPeriod` in apps/vendor-portal/src/lib/home.ts):
 * from the Monday of that zone's date to UTC's date.
 */
export function homeWeek(timezone: string, now: number): { from: string; to: string } {
  const today = Date.parse(new Intl.DateTimeFormat("en-CA", { timeZone: timezone }).format(now));
  const date = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  return {
    from: date(today - ((new Date(today).getUTCDay() + 6) % 7) * 86_400_000),
    to: date(now),
  };
}

export const USER = "0193a000-0000-7000-8000-000000000101";
export const OTHER_USER = "0193a000-0000-7000-8000-000000000102";
export const VENDOR = "0193a000-0000-7000-8000-000000000201";
export const OWNER_EMAIL = "owner@example.com";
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
    savedCardId?: string;
    part?: "order" | "delivery_extra" | "final_extra";
  } = {},
) {
  const refId = options.refId ?? uuidv7();
  const refType = options.refType ?? "order";
  const amountCents = options.amountCents ?? 5182;
  const approval = t.auth.approve({
    userId: USER,
    refType,
    refId,
    amountCents,
    pointsUsed: options.pointsUsed,
    savedCardId: options.savedCardId,
  });
  const out = (await t.h.hold(
    {
      userId: USER,
      refType,
      refId,
      amountCents,
      approvalId: approval,
      ...(options.part === undefined ? {} : { part: options.part }),
      ...(options.pointsUsed === undefined ? {} : { pointsUsed: options.pointsUsed }),
      ...(options.savedCardId === undefined ? {} : { savedCardId: options.savedCardId }),
      idempotencyKey: key(),
    },
    meta(),
  )) as { holdId: string };
  return { holdId: out.holdId, refId, refType, amountCents };
}
