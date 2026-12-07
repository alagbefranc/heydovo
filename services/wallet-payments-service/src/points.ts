/**
 * Dovo Points rules (docs/ALGORITHMS.md §6, D-089 items 5 and 7), as pure functions. Points are an
 * earned-only reward kept in their own ledger (wallet.points_entries), never money: they are never
 * bought, never paid out, and a refund never turns them into cash on a card.
 */

/** 1 point = $1 off an order. */
export const POINT_CENTS = 100;

/**
 * The owner's rules (D-089). They are not in packages/contracts settings yet (a contract change,
 * docs/CONTRACTS.md "Changes at step 12"); until then they are fixed here and the monthly budget
 * is not enforced (its amount is [CONFIRM owner]; docs/overnight/step-12-decisions.md).
 */
export const POINTS_RULES = {
  centsPerPoint: 10_000,
  welcomePoints: 2,
  welcomeAfterOrders: 2,
  arriveAfterDays: 7,
  maxPerOrder: 3,
  inactivityMonths: 12,
  warnDaysBefore: 60,
} as const;

/** 1 point per $100 of pre-tax subtotal, progress carried between orders. */
export function earnFromOrder(input: { carryCents: number; subtotalCents: number }): {
  points: number;
  carryCents: number;
} {
  const total = input.carryCents + input.subtotalCents;
  return {
    points: Math.floor(total / POINTS_RULES.centsPerPoint),
    carryCents: total % POINTS_RULES.centsPerPoint,
  };
}

/**
 * May a hold spend `requested` points? At most 3 per order, never more than the customer has
 * arrived. The cap by the order's service fee plus commission is checked at the charge, where
 * those are known (src/ledger.ts `splitsProblem`).
 */
export function spendableAtHold(input: {
  requested: number;
  available: number;
  amountCents: number;
}): boolean {
  const { requested } = input;
  return (
    Number.isInteger(requested) &&
    requested >= 0 &&
    requested <= POINTS_RULES.maxPerOrder &&
    requested <= input.available &&
    input.amountCents > 0
  );
}

/**
 * Points given back on a refund (D-089 item 6): in proportion to the cash refunded, as whole
 * points, counted cumulatively so pieces add up to the same as one refund; the last cent of a full
 * refund gives back every point still out. The card gets back only the cash part: this never
 * returns money.
 */
export function pointsBackOnRefund(input: {
  chargedCents: number;
  pointsUsed: number;
  refundedBefore: number;
  refundCents: number;
  returnedBefore: number;
}): number {
  const refunded = input.refundedBefore + input.refundCents;
  const due =
    refunded >= input.chargedCents
      ? input.pointsUsed
      : Math.floor((input.pointsUsed * refunded) / input.chargedCents);
  return Math.max(0, due - input.returnedBefore);
}

/**
 * Points given back when a hold is made smaller before the charge (D-159): in proportion to the
 * card amount given back, counted cumulatively against the amount first held, as whole points; the
 * release that ends the hold gives back every point still out.
 */
export function pointsBackBeforeCharge(
  h: { heldCents: number; amountCents: number; pointsUsed: number; pointsReturned: number },
  cents: number,
): number {
  return pointsBackOnRefund({
    chargedCents: h.heldCents,
    pointsUsed: h.pointsUsed,
    refundedBefore: h.heldCents - h.amountCents,
    refundCents: cents,
    returnedBefore: h.pointsReturned,
  });
}

/** The points a charge discounts: those the hold still uses after anything given back before it. */
export const pointsInUse = (h: { pointsUsed: number; pointsReturned: number }): number =>
  h.pointsUsed - h.pointsReturned;
