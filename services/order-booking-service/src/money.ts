import type { PaymentPlan, Settings, Totals } from "@heydovo/contracts";
import type { z } from "zod";

/**
 * The money rules order-booking decides (docs/ALGORITHMS.md §3, §12, §19; D-022, D-037, D-089).
 * Pure functions on integer cents: the wallet moves the money, this only works out how much.
 */

type S = z.output<typeof Settings>;
type Plan = z.output<typeof PaymentPlan>;
type T = z.output<typeof Totals>;

/** `amount × bps / 10000`, rounded half up (§3: at each line). */
export const bpsOf = (amount: number, bps: number): number =>
  Math.floor((amount * bps + 5_000) / 10_000);

/**
 * One province's tax rates in basis points: per item tax category, and on the fees. Never
 * hard-coded (§3): they come from config [CONFIRM with the accountant].
 */
export interface TaxRates {
  items: Record<string, number>;
  fees: number;
}

export interface PricedLine {
  unitPriceCents: number;
  qty: number;
  taxCategory: string;
}

/** The summary's amounts (§3), plus the delivery fee's own tax (refunded with that fee, §12). */
export function priceOrder(input: {
  lines: readonly PricedLine[];
  deliveryFeeCents: number;
  serviceFeeCents: number;
  rates: TaxRates;
}): { totals: T; deliveryFeeTaxCents: number } {
  let itemsSubtotalCents = 0;
  let itemsTaxCents = 0;
  for (const line of input.lines) {
    // Own keys only: a category named like an Object member ("constructor") has no rate.
    const rate = Object.hasOwn(input.rates.items, line.taxCategory)
      ? input.rates.items[line.taxCategory]
      : undefined;
    if (typeof rate !== "number") throw new Error("no tax rate for an item's category");
    const amount = line.unitPriceCents * line.qty;
    itemsSubtotalCents += amount;
    itemsTaxCents += bpsOf(amount, rate);
  }
  const deliveryFeeTaxCents = bpsOf(input.deliveryFeeCents, input.rates.fees);
  const feesTaxCents = deliveryFeeTaxCents + bpsOf(input.serviceFeeCents, input.rates.fees);
  const taxCents = itemsTaxCents + feesTaxCents;
  return {
    totals: {
      itemsSubtotalCents,
      itemsTaxCents,
      feesTaxCents,
      taxCents,
      deliveryFeeCents: input.deliveryFeeCents,
      serviceFeeCents: input.serviceFeeCents,
      totalCents: itemsSubtotalCents + taxCents + input.deliveryFeeCents + input.serviceFeeCents,
    },
    deliveryFeeTaxCents,
  };
}

/** The courier fee shown to the customer (§19 step 1). */
export const feeShown = (quoteFeeCents: number, adjustmentBps: number): number =>
  quoteFeeCents + bpsOf(quoteFeeCents, adjustmentBps);

/** A Dovo Point: 100 cents off an order (D-089 item 5). */
export const POINT_CENTS = 100;

/**
 * The card's share of an amount given back on an order paid partly with points (D-159): in
 * proportion to what the card paid of the total the PIN approved (the plan's `walletCents`),
 * rounded down, so a whole refund is all the card paid and the wallet returns the points in the
 * same proportion (its `pointsBackOnRefund`). An order with no points (every payment link): the
 * amount itself.
 */
export function cardShare(
  order: { paymentPlan: { walletCents: number; linkCents: number }; pointsUsed: number },
  cents: number,
): number {
  const total = order.paymentPlan.walletCents;
  const points = order.pointsUsed * POINT_CENTS;
  if (points <= 0 || total <= 0) return cents;
  return Math.floor((cents * (total - points)) / total);
}

/**
 * The most Dovo Points an order may use (D-089 item 5, docs/ALGORITHMS.md §6): 3, and never more
 * than its service fee plus commission.
 */
export const maxPoints = (serviceFeeCents: number, commissionCents: number): number =>
  Math.min(3, Math.floor((serviceFeeCents + commissionCents) / POINT_CENTS));

export const commissionOf = (subtotalCents: number, bps: number): number =>
  bpsOf(subtotalCents, bps);

/** What the platform pays the vendor for prepared items when an over-cap order is cancelled. */
export const compensation = (itemsSubtotalCents: number, commissionBps: number): number =>
  itemsSubtotalCents - commissionOf(itemsSubtotalCents, commissionBps);

/** auth-security's `getSpendAllowance` answer (§7). */
export interface Allowance {
  walletApprovals: "allowed" | "capped" | "blocked";
  remainingCents?: number | undefined;
}

/**
 * How the total is paid (D-089 item 4): all approved with the PIN as a hold on a saved card, or all
 * by payment link; never split. After a PIN reset an amount above the allowance goes by link.
 */
export function paymentPlan(totalCents: number, allowance: Allowance, hasSavedCard: boolean): Plan {
  const byPin =
    hasSavedCard &&
    (allowance.walletApprovals === "allowed" ||
      (allowance.walletApprovals === "capped" && totalCents <= (allowance.remainingCents ?? 0)));
  return byPin
    ? { walletCents: totalCents, linkCents: 0 }
    : { walletCents: 0, linkCents: totalCents };
}

/** §19 step 2: a fresh quote at confirmation changes the summary only above the cap. */
export const quoteAtConfirmation = (
  shownCents: number,
  newShownCents: number,
  s: S,
): { changed: boolean } => ({ changed: newShownCents > shownCents + s.deliveryAbsorbCapCents });

/** §19 step 3: the booked fee is within the fee shown plus the cap. */
export const withinCap = (shownCents: number, quoteCents: number, s: S): boolean =>
  quoteCents <= shownCents + s.deliveryAbsorbCapCents;

export type AfterRequote =
  | { kind: "book" }
  | { kind: "absorb_below_ask"; absorbedCents: number }
  | { kind: "ask"; extraCents: number };

/** After the one re-quote (D-022, D-037): the customer is asked only about the part above the cap. */
export function afterRequote(shownCents: number, quoteCents: number, s: S): AfterRequote {
  if (withinCap(shownCents, quoteCents, s)) return { kind: "book" };
  const extraCents = quoteCents - shownCents - s.deliveryAbsorbCapCents;
  if (extraCents < s.deliveryAskMinCents) {
    return { kind: "absorb_below_ask", absorbedCents: quoteCents - shownCents };
  }
  return { kind: "ask", extraCents };
}

/** No choice in time, or an agreed extra not paid: absorb up to the ceiling, else cancel. */
export function noReplyOutcome(
  shownCents: number,
  quoteCents: number,
  s: S,
): { kind: "absorb" | "cancel"; riseCents: number } {
  const riseCents = quoteCents - shownCents;
  return { kind: riseCents <= s.deliveryAbsorbMaxCents ? "absorb" : "cancel", riseCents };
}

const NOTHING_PAID = ["DRAFT", "SUMMARY_SHOWN", "AWAITING_PAYMENT"];
const PREPARED = ["ACCEPTED", "PREPARING", "READY", "READY_FOR_PICKUP", "COURIER_ASSIGNED"];

/**
 * A product order's cancellation (§12): what goes back and what is kept. Before the vendor accepts,
 * everything; after, minus the prepared items (and the courier fee with its tax once a courier is
 * booked); after pickup, no cancellation (undefined).
 */
export function cancelRefund(order: {
  status: string;
  totals: T;
  deliveryFeeTaxCents: number;
  courierBooked: boolean;
}): { refundCents: number; keptCents: number } | undefined {
  const { totals } = order;
  if (NOTHING_PAID.includes(order.status)) return { refundCents: 0, keptCents: 0 };
  if (order.status === "CONFIRMED") return { refundCents: totals.totalCents, keptCents: 0 };
  if (!PREPARED.includes(order.status)) return undefined;
  let keptCents = totals.itemsSubtotalCents + totals.itemsTaxCents;
  if (order.courierBooked) keptCents += totals.deliveryFeeCents + order.deliveryFeeTaxCents;
  return { refundCents: totals.totalCents - keptCents, keptCents };
}
