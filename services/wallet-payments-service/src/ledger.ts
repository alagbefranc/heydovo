import type { CaptureSplits, RefundReasonKind } from "@heydovo/contracts";
import type { z } from "zod";

/**
 * The double-entry ledger's rules (docs/ALGORITHMS.md §3, §6, §12, §21), as pure functions: what
 * each money movement posts. Sign: + debit, − credit. Every list returned here sums to zero, and the
 * database refuses a transaction whose entries do not (migration 0028's deferred trigger), so a bug
 * here cannot post an unbalanced transaction. Integer cents only.
 */

export const ACCOUNT = {
  stripeClearing: "stripe_clearing",
  feeRevenue: "platform_fee_revenue",
  commissionRevenue: "platform_commission_revenue",
  taxPayable: "tax_payable",
  deliverySubsidy: "delivery_subsidy_expense",
  refundExpense: "refund_expense",
  chargebackReserve: "chargeback_reserve",
  chargebackLoss: "chargeback_loss",
  /** The platform's cost of a Dovo Points discount (D-089 item 5; [CONFIRM accountant]). */
  pointsExpense: "points_discount_expense",
} as const;

export const vendorPayable = (vendorId: string) => `vendor_payable:${vendorId}`;
export const deliveryPayable = (provider: string) => `delivery_payable:${provider}`;
/** Money paid by link, between the payment and the charge (§6). */
export const userHold = (holdId: string) => `user_hold:${holdId}`;

/** Every account code the ledger accepts; the table checks the same pattern. */
export const accountPattern =
  /^(stripe_clearing|platform_fee_revenue|platform_commission_revenue|tax_payable|delivery_subsidy_expense|refund_expense|chargeback_reserve|chargeback_loss|points_discount_expense|vendor_payable:[0-9a-f-]{36}|user_hold:[0-9a-f-]{36}|delivery_payable:[a-z0-9_]{1,40})$/;

export interface Line {
  account: string;
  amountCents: number;
}

export const isBalanced = (lines: readonly Line[]): boolean =>
  lines.length >= 2 && lines.reduce((sum, line) => sum + line.amountCents, 0) === 0;

type Reason = z.infer<typeof RefundReasonKind>;
/** The charge's splits, as packages/contracts validates them. */
export type Splits = z.infer<typeof CaptureSplits>;

/** The order's gross total, before a points discount. */
const grossOf = (s: Splits): number =>
  s.itemsSubtotalCents +
  s.vendorCollectedTaxCents +
  s.platformRemittedItemsTaxCents +
  s.serviceFeeCents +
  s.feesTaxCents +
  s.deliveryFeeShownCents;

/** What the card is charged: the order total minus the points discount (D-089 item 5). */
export const chargeTotal = (s: Splits, pointsCents: number): number => grossOf(s) - pointsCents;

/** Round half up, as every line of §3. */
export const commissionFor = (subtotalCents: number, bps: number): number =>
  Math.floor((subtotalCents * bps + 5000) / 10000);

/**
 * Why a set of splits cannot be posted, or undefined. The commission must be §3's rounding of the
 * subtotal; a delivery fee needs the booked fee and the courier; points never exceed the order's
 * service fee plus commission (D-089), checked on the order as approved (`capPoints`). A charge
 * of what is left after part was given back before it (a cancellation once the store accepted
 * charges the prepared items alone, without the service fee) is not held to it: Hey Dovo covers the
 * points above that charge's fee plus commission (the owner, 2026-12-07, D-161).
 */
export function splitsProblem(
  s: Splits,
  pointsCents: number,
  options: {
    capPoints: boolean;
    /**
     * The parts of the same booking already charged (D-166 item 3): the commission is §3's
     * rounding of the final pre-tax total, so this part's is that less what they already took.
     */
    prior?: { subtotalCents: number; commissionCents: number } | undefined;
  } = { capPoints: true },
): string | undefined {
  const prior = options.prior ?? { subtotalCents: 0, commissionCents: 0 };
  if (
    s.commissionCents !==
    commissionFor(prior.subtotalCents + s.itemsSubtotalCents, s.commissionBps) -
      prior.commissionCents
  )
    return "commission";
  if (s.commissionCents > s.itemsSubtotalCents) return "commission";
  if (s.deliveryFeeShownCents > 0 && s.deliveryBookedFeeCents === undefined)
    return "delivery_booked";
  if (s.deliveryBookedFeeCents !== undefined && s.deliveryProvider === undefined)
    return "delivery_provider";
  if (s.deliveryProvider !== undefined && !/^[a-z0-9_]{1,40}$/.test(s.deliveryProvider))
    return "delivery_provider";
  if (pointsCents < 0 || pointsCents % 100 !== 0) return "points";
  if (options.capPoints && pointsCents > s.serviceFeeCents + s.commissionCents) return "points";
  if (chargeTotal(s, pointsCents) <= 0) return "total";
  return undefined;
}

/**
 * The charge (§6): source → vendor_payable, commission, service fee, tax, delivery_payable (the
 * booked fee) and the delivery subsidy line in either direction, so `delivery_payable` always equals
 * what the courier bills. `source` is stripe_clearing for a card hold, user_hold for a link payment.
 * Call only with splits `splitsProblem` accepts.
 */
export function chargeLines(s: Splits, options: { source: string; pointsCents: number }): Line[] {
  const raw: Line[] = [
    { account: options.source, amountCents: chargeTotal(s, options.pointsCents) },
    { account: ACCOUNT.pointsExpense, amountCents: options.pointsCents },
    {
      account: vendorPayable(s.vendorId),
      amountCents: -(s.itemsSubtotalCents + s.vendorCollectedTaxCents - s.commissionCents),
    },
    { account: ACCOUNT.commissionRevenue, amountCents: -s.commissionCents },
    { account: ACCOUNT.feeRevenue, amountCents: -s.serviceFeeCents },
    {
      account: ACCOUNT.taxPayable,
      amountCents: -(s.feesTaxCents + s.platformRemittedItemsTaxCents),
    },
  ];
  if (s.deliveryBookedFeeCents !== undefined && s.deliveryProvider !== undefined) {
    raw.push(
      { account: deliveryPayable(s.deliveryProvider), amountCents: -s.deliveryBookedFeeCents },
      // Higher booked fee: a debit (absorbed). Lower: a credit (kept). Equal: nothing.
      {
        account: ACCOUNT.deliverySubsidy,
        amountCents: s.deliveryBookedFeeCents - s.deliveryFeeShownCents,
      },
    );
  }
  return merge(raw);
}

/** Drops zero lines and merges lines of one account, keeping first-seen order. */
function merge(lines: readonly Line[]): Line[] {
  const totals = new Map<string, number>();
  for (const line of lines) {
    totals.set(line.account, (totals.get(line.account) ?? 0) + line.amountCents);
  }
  return [...totals]
    .filter(([, amount]) => amount !== 0)
    .map(([account, amountCents]) => ({ account, amountCents }));
}

/**
 * Splits `numer/denom` of each value into integers that add up exactly to `numer/denom` of the
 * total (which must be a whole number): each part floored, then the cents left over go to the
 * largest remainders, ties to the earlier value.
 */
export function allocate(values: readonly number[], numer: number, denom: number): number[] {
  const total = values.reduce((a, b) => a + b, 0);
  const target = (total * numer) / denom;
  if (!Number.isInteger(target)) throw new Error("allocate: the share is not whole");
  const parts = values.map((v) => Math.floor((v * numer) / denom));
  const remainders = values.map((v, i) => v * numer - (parts[i] ?? 0) * denom);
  let left = target - parts.reduce((a, b) => a + b, 0);
  const order = remainders.map((rem, i) => ({ rem, i })).sort((a, b) => b.rem - a.rem || a.i - b.i);
  for (const { i } of order) {
    if (left <= 0) break;
    parts[i] = (parts[i] ?? 0) + 1;
    left -= 1;
  }
  return parts;
}

/** Refunds the vendor bears (§12, "vendor fault → deducted from vendor payable"). */
const VENDOR_FAULT: readonly Reason[] = ["item_issue", "substitution_refused", "vendor_declined"];
/** Refunds a person decided as goodwill, paid by the platform (§12, §20). */
const PLATFORM_PAYS: readonly Reason[] = ["goodwill", "other"];

/**
 * A refund after the charge (§6, §12), money back to the card through Stripe: vendor fault from
 * the vendor's payable, goodwill from refund_expense, anything else reverses the charge's lines in
 * proportion to what is still left of each. "Left" is the charged line plus what earlier refunds of
 * this charge (`reversedBefore`, every line they posted) already took back, so no line is ever
 * reversed past zero: a store is never charged back more than it was credited (the owner,
 * 2026-12-04), and after a vendor-fault refund the rest comes from the platform's lines. Refunds
 * in pieces end exactly where one full refund ends. `charged` is the charge's own lines; its first
 * line is the source.
 */
export function refundLines(
  charged: readonly Line[],
  r: {
    reason: Reason;
    refundedBefore: number;
    refundCents: number;
    chargedCents: number;
    /** Every line earlier refunds of this charge posted. */
    reversedBefore: readonly Line[];
  },
): Line[] {
  if (r.refundCents <= 0 || r.refundedBefore + r.refundCents > r.chargedCents) {
    throw new Error("refundLines: outside what was charged");
  }
  const back = { account: ACCOUNT.stripeClearing, amountCents: -r.refundCents };
  const rest = charged.slice(1).map((l) => ({
    account: l.account,
    amountCents:
      l.amountCents +
      r.reversedBefore
        .filter((e) => e.account === l.account)
        .reduce((sum, e) => sum + e.amountCents, 0),
  }));
  if (VENDOR_FAULT.includes(r.reason)) {
    const vendor = rest.find((l) => l.account.startsWith("vendor_payable:"));
    if (vendor === undefined) throw new Error("refundLines: no vendor on the charge");
    // Never more than is left of the vendor's credit (review Medium 10): the service fee,
    // platform tax and delivery it never received are the platform's ([CONFIRM accountant]).
    const fromVendor = Math.min(r.refundCents, Math.max(0, -vendor.amountCents));
    return merge([
      { account: vendor.account, amountCents: fromVendor },
      { account: ACCOUNT.refundExpense, amountCents: r.refundCents - fromVendor },
      back,
    ]);
  }
  if (PLATFORM_PAYS.includes(r.reason)) {
    return [{ account: ACCOUNT.refundExpense, amountCents: r.refundCents }, back];
  }
  // Each earlier refund took back at most its own amount, so what is left covers this one.
  const left = -rest.reduce((sum, l) => sum + l.amountCents, 0);
  if (left < r.refundCents) throw new Error("refundLines: less left than the refund");
  const parts = allocate(
    rest.map((l) => l.amountCents),
    r.refundCents,
    left,
  );
  return merge([
    ...rest.map((l, i) => ({ account: l.account, amountCents: -(parts[i] ?? 0) })),
    back,
  ]);
}

/** The platform pays the vendor for prepared items: an over-cap cancel (§6, D-022), or no courier (D-241). */
export const compensationLines = (vendorId: string, amountCents: number): Line[] => [
  { account: ACCOUNT.refundExpense, amountCents },
  { account: vendorPayable(vendorId), amountCents: -amountCents },
];

/** A link payment arrives: stripe_clearing → user_hold (§6). */
export const linkPaidLines = (holdId: string, amountCents: number): Line[] => [
  { account: ACCOUNT.stripeClearing, amountCents },
  { account: userHold(holdId), amountCents: -amountCents },
];

/** Link money not charged goes back to the card: user_hold → stripe_clearing. */
export const linkReturnedLines = (holdId: string, amountCents: number): Line[] => [
  { account: userHold(holdId), amountCents },
  { account: ACCOUNT.stripeClearing, amountCents: -amountCents },
];

/** A vendor payout by Stripe Connect transfer (§6, §13). */
export const payoutLines = (vendorId: string, amountCents: number): Line[] => [
  { account: vendorPayable(vendorId), amountCents },
  { account: ACCOUNT.stripeClearing, amountCents: -amountCents },
];

/**
 * Chargebacks (§21): Stripe takes the disputed amount when the dispute opens (the reserve); won,
 * it comes back; lost, it becomes a loss.
 */
export const chargebackLines = {
  opened: (amountCents: number): Line[] => [
    { account: ACCOUNT.chargebackReserve, amountCents },
    { account: ACCOUNT.stripeClearing, amountCents: -amountCents },
  ],
  won: (amountCents: number): Line[] => [
    { account: ACCOUNT.stripeClearing, amountCents },
    { account: ACCOUNT.chargebackReserve, amountCents: -amountCents },
  ],
  lost: (amountCents: number): Line[] => [
    { account: ACCOUNT.chargebackLoss, amountCents },
    { account: ACCOUNT.chargebackReserve, amountCents: -amountCents },
  ],
};
