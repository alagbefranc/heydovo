import { walletPaymentsEvents } from "@heydovo/contracts";
import type { RefType } from "@heydovo/contracts";

import { DAY_MS, emit, keyedWrite, sha256, stableId, SYSTEM } from "./deps";
import type { Deps } from "./deps";
import { chargedOffSessionAfterLapse } from "./lapse";
import {
  ACCOUNT,
  chargeLines,
  chargeTotal,
  compensationLines,
  linkReturnedLines,
  splitsProblem,
  userHold,
} from "./ledger";
import { AppError } from "./lib/errors";
import {
  earnFromOrder,
  POINT_CENTS,
  pointsBackBeforeCharge,
  pointsInUse,
  POINTS_RULES,
  spendableAtHold,
} from "./points";
import { refuse } from "./refuse";
import { StripeError } from "./stripe";
import type { StripeRefund } from "./stripe";
import type { Splits } from "./ledger";
import type { HoldRow, Part, Tx } from "./store";
import { pickCard } from "./vault";

/**
 * Holds, the charge at fulfilment, releases and the vendor's compensation (docs/ALGORITHMS.md §6,
 * §8; D-089). A card hold is a Stripe PaymentIntent with manual capture placed only after
 * auth-security redeemed the customer's one-time PIN approval; it posts nothing until the charge.
 * Money paid at once by link (`link`) is held in `user_hold:{holdId}` until the charge; a link
 * authorised on our pay page (`link_auth`, D-152) is a PaymentIntent with manual capture, captured
 * and released exactly as a card hold (src/links.ts).
 */

/** A Stripe failure as the caller's refusal: a decline is the customer's card, anything else is ours. */
export function stripeRefusal(error: unknown, declined: "INSUFFICIENT_FUNDS" | "CONFLICT"): never {
  if (error instanceof StripeError) {
    if (error.failure === "unavailable") throw refuse("UNAVAILABLE");
    throw refuse(declined);
  }
  throw error;
}

const PART = (part: Part | undefined): Part => part ?? "order";

/** Stripe's smallest charge in CAD (its minimum charge amounts): 50 cents. */
export const STRIPE_MIN_CENTS = 50;

/**
 * The key a hold redeems its PIN approval under. auth-security answers the same key with the same
 * yes, and binds no part, so a part other than the order redeems under its own key: the order's
 * approval and key sent again for another part is refused, never a second hold (review F1, D-174).
 * The order's key is unchanged, so a retry in flight across this change still finds its yes.
 */
const redeemKey = async (part: Part, key: string): Promise<string> =>
  part === "order" ? key : `${part}:${await sha256(key)}`;

interface HoldInput {
  userId: string;
  refType: RefType;
  refId: string;
  amountCents: number;
  approvalId: string;
  part?: Part | undefined;
  savedCardId?: string | undefined;
  pointsUsed?: number | undefined;
  idempotencyKey: string;
}

export async function hold(deps: Deps, input: HoldInput, correlationId: string) {
  const part = PART(input.part);
  const points = input.pointsUsed ?? 0;
  // No points on a booking's final price (D-166 item 12): refused before anything is read or the
  // approval is spent, so the same approval can still hold without them.
  if (part === "final_extra" && points > 0) throw refuse("VALIDATION_FAILED");
  // Stripe charges nothing under 50 cents (CAD): refused before the approval is spent (D-174).
  if (part === "final_extra" && input.amountCents < STRIPE_MIN_CENTS)
    throw refuse("VALIDATION_FAILED");
  /** A PaymentIntent this call created that a refusal must not leave holding the customer's money. */
  let heldAtStripe: string | undefined;
  try {
    return await keyedWrite(deps, {
      method: `hold:${part}`,
      input: { ...input },
      prepare: async () => {
        const holdId = await stableId(`hold:${part}:${input.idempotencyKey}`);
        const now = new Date(deps.now());
        const pre = await deps.store.tx(SYSTEM, async (tx) => ({
          live: (await tx.holdsFor(input.refType, input.refId)).some(
            (h) => h.part === part && h.status !== "released",
          ),
          customer: await tx.customer(input.userId),
          cards: await tx.cards(input.userId),
          points: await tx.pointsBalance(input.userId, now),
        }));
        // Checked before the approval is spent: one live hold per order part (the extra courier
        // cost is its own part, D-022), a saved card of this customer, points they have.
        if (pre.live) throw refuse("LIMIT_EXCEEDED");
        const card = pickCard(pre.cards, input.savedCardId);
        if (card === undefined || pre.customer === undefined) throw refuse("INSUFFICIENT_FUNDS");
        if (
          !spendableAtHold({
            requested: points,
            available: pre.points.available,
            amountCents: input.amountCents,
          })
        ) {
          throw refuse("LIMIT_EXCEEDED");
        }
        // No approval, no hold (§8). The key is the caller's, so a retry gets the same yes. The
        // card chosen on the approve page and the points travel exactly as the caller sent them:
        // auth-security binds both ways (D-156 item 5), so neither can change after the PIN.
        await deps.auth.redeemApproval(
          {
            approvalId: input.approvalId,
            bound: {
              userId: input.userId,
              refType: input.refType,
              refId: input.refId,
              amountCents: input.amountCents,
              ...(input.savedCardId === undefined ? {} : { savedCardId: input.savedCardId }),
              ...(input.pointsUsed === undefined ? {} : { pointsUsed: input.pointsUsed }),
            },
            idempotencyKey: await redeemKey(part, input.idempotencyKey),
          },
          correlationId,
        );
        let pi;
        try {
          pi = await deps.stripe.createPaymentIntent({
            amountCents: input.amountCents,
            customerId: pre.customer,
            paymentMethodId: card.paymentMethodId,
            capture: "manual",
            offSession: false,
            metadata: {
              purpose: "order_hold",
              holdId,
              userId: input.userId,
              refType: input.refType,
              refId: input.refId,
              part,
            },
            transferGroup: input.refId,
            idempotencyKey: `wallet:hold:${holdId}`,
          });
        } catch (error) {
          stripeRefusal(error, "INSUFFICIENT_FUNDS");
        }
        if (pi.status !== "requires_capture") {
          // 3-D Secure needs the customer on our page (step 14): never leave it half placed.
          await deps.stripe
            .cancelPaymentIntent(pi.id, `wallet:hold-cancel:${holdId}`)
            .catch(() => undefined);
          throw refuse("INSUFFICIENT_FUNDS");
        }
        heldAtStripe = pi.id;
        return { holdId, card, paymentIntentId: pi.id };
      },
      work: async (tx, p) => {
        const now = new Date(deps.now());
        if (points > 0) {
          // One customer's holds spend points one at a time (review Medium 7).
          await tx.lockKey("points", input.userId);
          const balance = await tx.pointsBalance(input.userId, now);
          if (balance.available < points) throw refuse("LIMIT_EXCEEDED");
          await tx.insertPoints({
            id: await stableId(`points:spend:${p.holdId}`),
            userId: input.userId,
            kind: "spend",
            points: -points,
            refType: input.refType,
            refId: input.refId,
            entryKey: `spend:${p.holdId}`,
            availableAt: now,
            createdAt: now,
          });
        }
        const row: HoldRow = {
          id: p.holdId,
          userId: input.userId,
          refType: input.refType,
          refId: input.refId,
          part,
          kind: "card",
          heldCents: input.amountCents,
          amountCents: input.amountCents,
          pointsUsed: points,
          savedCardId: p.card.id,
          stripePaymentIntentId: p.paymentIntentId,
          status: "held",
          capturedCents: 0,
          refundedCents: 0,
          pointsReturned: 0,
          pointsEarned: 0,
          pointsClawedBack: 0,
          itemsSubtotalCents: 0,
          vendorTaxCents: 0,
          commissionCents: 0,
          createdAt: now,
        };
        try {
          await tx.insertHold(row);
        } catch (error) {
          if ((error as { code?: unknown }).code === "23505") throw refuse("LIMIT_EXCEEDED");
          throw error;
        }
        await emit(tx, deps.now, walletPaymentsEvents["hold.created"], {
          data: {
            holdId: row.id,
            userId: row.userId,
            refType: row.refType,
            refId: row.refId,
            amountCents: row.amountCents,
          },
          correlationId,
          idempotencyKey: `hold.created:${row.id}`,
        });
        return { holdId: row.id };
      },
    });
  } catch (error) {
    // A refusal after Stripe held (points spent meanwhile, a second hold): give the hold back. A
    // database failure keeps it: the retry finds Stripe's same hold under the same key.
    if (heldAtStripe !== undefined && error instanceof AppError && error.code !== "UNAVAILABLE") {
      await deps.stripe
        .cancelPaymentIntent(heldAtStripe, `wallet:hold-cancel:${heldAtStripe}`)
        .catch(() => undefined);
    }
    throw error;
  }
}

/**
 * What of a link payment goes back before or with its charge: the ledger transaction it posts, whose
 * id is also the `refund_id` on Stripe's refund, so each is found again (`refundOnce`) and finance
 * can match the two.
 */
const chargeRestId = (h: HoldRow) => stableId(`tx:charge-rest:${h.id}`);
const releaseId = (key: string) => stableId(`tx:release:${key}`);

async function liveHold(deps: Deps, holdId: string): Promise<HoldRow> {
  const h = await deps.store.tx(SYSTEM, (tx) => tx.hold(holdId));
  if (h === undefined) throw refuse("NOT_FOUND");
  if (h.status !== "held") throw refuse("CONFLICT");
  return h;
}

export async function capture(
  deps: Deps,
  input: { holdId: string; splits: Splits; idempotencyKey: string },
  correlationId: string,
) {
  return keyedWrite(deps, {
    method: "capture",
    input: { ...input },
    prepare: async () => {
      const h = await liveHold(deps, input.holdId);
      // Only the points still in use: any given back with a release before the charge are not
      // discounted again (D-159). The cap is the order's as approved, while nothing was given back.
      const pointsCents = pointsInUse(h) * POINT_CENTS;
      const asApproved = h.amountCents === h.heldCents;
      const prior = h.refType === "booking" ? await chargedBefore(deps, h) : undefined;
      if (splitsProblem(input.splits, pointsCents, { capPoints: asApproved, prior }) !== undefined)
        throw refuse("VALIDATION_FAILED");
      const total = chargeTotal(input.splits, pointsCents);
      // Never more than approved (D-089): anything above needs a new summary and consent.
      if (total > h.amountCents) throw refuse("VALIDATION_FAILED");
      let paymentIntentId = h.stripePaymentIntentId;
      if (h.kind !== "link") {
        try {
          await deps.stripe.capturePaymentIntent({
            id: h.stripePaymentIntentId ?? "",
            amountCents: total,
            idempotencyKey: `wallet:capture:${h.id}`,
          });
        } catch (error) {
          if (!(error instanceof StripeError) || error.failure !== "invalid") {
            stripeRefusal(error, "CONFLICT");
          }
          // Stripe refused the capture: read why before anything else moves (review High 2).
          let pi;
          try {
            pi = await deps.stripe.getPaymentIntent(h.stripePaymentIntentId ?? "");
          } catch (readError) {
            stripeRefusal(readError, "CONFLICT");
          }
          if (pi.status === "succeeded" && pi.amountReceivedCents === total) {
            // Captured already (our write after it was lost): record it, never charge again.
          } else if (
            pi.status === "canceled" &&
            pi.cancellationReason === "automatic" &&
            chargedOffSessionAfterLapse(h)
          ) {
            // A card hold lasts about 7 days. A trades booking past it is charged off-session
            // under the agreement given with the PIN at booking (D-089 item 3); an order never is,
            // nor a link authorisation (no saved card; a booking's link is charged at once, D-152).
            paymentIntentId = await chargeOffSession(deps, h, total, correlationId);
          } else {
            // Money that cannot be taken is never pretended taken: refused as before, and when
            // the authorisation lapsed, ops are told (D-165; the hold id only).
            if (pi.status === "canceled" && pi.cancellationReason === "automatic") {
              deps.logger(correlationId).error("capture after the authorisation lapsed", {
                code: "capture_after_lapse",
                holdId: h.id,
              });
            }
            throw refuse("CONFLICT");
          }
        }
      } else if (h.amountCents > total) {
        // Paid by link: what is not charged goes back to the card now.
        try {
          await refundOnce(
            deps,
            {
              paymentIntentId: h.stripePaymentIntentId ?? "",
              amountCents: h.amountCents - total,
              idempotencyKey: `wallet:capture-rest:${h.id}`,
              refundId: await chargeRestId(h),
              markedBefore: h.id,
              holdId: h.id,
            },
            correlationId,
          );
        } catch (error) {
          stripeRefusal(error, "CONFLICT");
        }
      }
      return { total, paymentIntentId, pointsCents };
    },
    work: async (tx, p) => {
      const h = await tx.hold(input.holdId, true);
      if (h === undefined) throw refuse("NOT_FOUND");
      // A part released since prepare read the hold: never record more than is now approved, and
      // never other points than Stripe was charged for (a release may have given one back, D-159).
      if (
        h.status !== "held" ||
        p.total > h.amountCents ||
        pointsInUse(h) * POINT_CENTS !== p.pointsCents
      )
        throw refuse("CONFLICT");
      const now = new Date(deps.now());
      const source = h.kind === "link" ? userHold(h.id) : ACCOUNT.stripeClearing;
      const posted = await tx.post({
        id: await stableId(`tx:charge:${h.id}`),
        kind: "charge",
        refType: h.refType,
        refId: h.refId,
        entryKey: `charge:${h.refType}:${h.refId}:${h.part}`,
        lines: chargeLines(input.splits, { source, pointsCents: p.pointsCents }),
        createdAt: now,
      });
      if (!posted) throw refuse("CONFLICT");
      if (h.kind === "link" && h.amountCents > p.total) {
        await tx.post({
          id: await chargeRestId(h),
          kind: "link_returned",
          refType: h.refType,
          refId: h.refId,
          entryKey: `charge-rest:${h.refType}:${h.refId}:${h.part}`,
          lines: linkReturnedLines(h.id, h.amountCents - p.total),
          createdAt: now,
        });
      }
      const s = input.splits;
      const saved: HoldRow = {
        ...h,
        status: "captured",
        capturedCents: p.total,
        vendorId: s.vendorId,
        itemsSubtotalCents: s.itemsSubtotalCents,
        vendorTaxCents: s.vendorCollectedTaxCents,
        commissionCents: s.commissionCents,
        stripePaymentIntentId: p.paymentIntentId,
        capturedAt: now,
        // No points on bookings for now (D-166 item 12): neither earned nor counted as an order.
        pointsEarned:
          h.part === "order" && h.refType !== "booking"
            ? await earnPoints(tx, h, s.itemsSubtotalCents, now)
            : 0,
      };
      await tx.saveHold(saved);
      await emit(tx, deps.now, walletPaymentsEvents["hold.captured"], {
        data: {
          holdId: h.id,
          userId: h.userId,
          refType: h.refType,
          refId: h.refId,
          amountCents: p.total,
        },
        correlationId,
        idempotencyKey: `hold.captured:${h.id}`,
      });
      return { holdId: h.id, capturedCents: p.total };
    },
  });
}

/**
 * What the booking's other parts already charged (the call-out, or its final extra; D-166 item 3):
 * their pre-tax subtotal and commission, so the commission over every part of the booking is §3's
 * rounding of 8% of the final pre-tax total, whichever part is charged first. order-booking
 * charges a booking's parts one after the other; two charged at the same moment would each round
 * alone (at most a cent apart), as before this rule.
 */
async function chargedBefore(deps: Deps, h: HoldRow) {
  const holds = await deps.store.tx(SYSTEM, (tx) => tx.holdsFor(h.refType, h.refId));
  const charged = holds.filter((o) => o.id !== h.id && o.status === "captured");
  return {
    subtotalCents: charged.reduce((sum, o) => sum + o.itemsSubtotalCents, 0),
    commissionCents: charged.reduce((sum, o) => sum + o.commissionCents, 0),
  };
}

/**
 * The trades job charged off-session after its hold lapsed (D-089 item 3). A charge refused
 * (declined, the card gone, anything but paid) is CONFLICT and logged at error for ops, ids only
 * (`offsession_declined`; review F4): D-166 item 8 has order-booking text a pay link and pay the
 * trade only once the money is collected (docs/PENDING.md). Stripe unreachable stays UNAVAILABLE.
 */
async function chargeOffSession(
  deps: Deps,
  h: HoldRow,
  total: number,
  correlationId: string,
): Promise<string> {
  try {
    return await chargeOffSessionOnce(deps, h, total);
  } catch (error) {
    if (error instanceof AppError && error.code === "CONFLICT") {
      deps.logger(correlationId).error("off-session charge refused", {
        code: "offsession_declined",
        holdId: h.id,
      });
    }
    throw error;
  }
}

async function chargeOffSessionOnce(deps: Deps, h: HoldRow, total: number): Promise<string> {
  const { customer, card } = await deps.store.tx(SYSTEM, async (tx) => ({
    customer: await tx.customer(h.userId),
    card: (await tx.cards(h.userId)).find((c) => c.id === h.savedCardId),
  }));
  if (customer === undefined || card === undefined) throw refuse("CONFLICT");
  let pi;
  try {
    pi = await deps.stripe.createPaymentIntent({
      amountCents: total,
      customerId: customer,
      paymentMethodId: card.paymentMethodId,
      capture: "automatic",
      offSession: true,
      metadata: {
        purpose: "order_charge",
        holdId: h.id,
        userId: h.userId,
        refType: h.refType,
        refId: h.refId,
        part: h.part,
      },
      transferGroup: h.refId,
      idempotencyKey: `wallet:charge:${h.id}`,
    });
  } catch (error) {
    stripeRefusal(error, "CONFLICT");
  }
  if (pi.status !== "succeeded") throw refuse("CONFLICT");
  return pi.id;
}

/**
 * Points the order earns at completion (§6): 1 per $100 of pre-tax subtotal with progress carried,
 * 2 welcome points at the second completed order; all arrive 7 days later. The monthly budget is
 * not enforced yet (its amount is [CONFIRM owner]).
 */
async function earnPoints(tx: Tx, h: HoldRow, subtotalCents: number, now: Date): Promise<number> {
  const progress = (await tx.progress(h.userId, true)) ?? {
    userId: h.userId,
    carryCents: 0,
    completedOrders: 0,
  };
  const earned = earnFromOrder({ carryCents: progress.carryCents, subtotalCents });
  const completedOrders = progress.completedOrders + 1;
  await tx.saveProgress({
    userId: h.userId,
    carryCents: earned.carryCents,
    completedOrders,
    lastCompletedAt: now,
  });
  const availableAt = new Date(+now + POINTS_RULES.arriveAfterDays * DAY_MS);
  if (earned.points > 0) {
    await tx.insertPoints({
      id: await stableId(`points:earn:${h.id}`),
      userId: h.userId,
      kind: "earn",
      points: earned.points,
      refType: h.refType,
      refId: h.refId,
      entryKey: `earn:${h.id}`,
      availableAt,
      createdAt: now,
    });
  }
  if (completedOrders === POINTS_RULES.welcomeAfterOrders) {
    await tx.insertPoints({
      id: await stableId(`points:welcome:${h.userId}`),
      userId: h.userId,
      kind: "welcome",
      points: POINTS_RULES.welcomePoints,
      entryKey: `welcome:${h.userId}`,
      availableAt,
      createdAt: now,
    });
  }
  return earned.points;
}

export async function release(
  deps: Deps,
  input: { holdId: string; amountCents?: number | undefined; idempotencyKey: string },
  correlationId: string,
) {
  return keyedWrite(deps, {
    method: "release",
    input: { ...input },
    prepare: async () => {
      const h = await liveHold(deps, input.holdId);
      const cents = Math.min(input.amountCents ?? h.amountCents, h.amountCents);
      const whole = cents === h.amountCents;
      try {
        if (h.kind !== "link" && whole) {
          await voidAuthorisation(deps, h, `wallet:release:${h.id}`, correlationId);
        } else if (h.kind === "link") {
          await refundOnce(
            deps,
            {
              paymentIntentId: h.stripePaymentIntentId ?? "",
              amountCents: cents,
              idempotencyKey: `wallet:release:${input.idempotencyKey}`,
              refundId: await releaseId(input.idempotencyKey),
              markedBefore: h.id,
              holdId: h.id,
            },
            correlationId,
          );
        }
      } catch (error) {
        stripeRefusal(error, "CONFLICT");
      }
      // A part of a card hold or link authorisation needs no call: the charge simply takes less
      // (Stripe cannot shrink an authorisation), and the rest is released when the charge is made.
      return { cents, whole, amountBefore: h.amountCents };
    },
    work: async (tx, p) => {
      const h = await tx.hold(input.holdId, true);
      if (h === undefined) throw refuse("NOT_FOUND");
      if (h.status !== "held" || h.amountCents !== p.amountBefore) throw refuse("CONFLICT");
      const now = new Date(deps.now());
      if (h.kind === "link") {
        await tx.post({
          id: await releaseId(input.idempotencyKey),
          kind: "link_returned",
          refType: h.refType,
          refId: h.refId,
          entryKey: `release:${h.id}:${input.idempotencyKey}`,
          lines: linkReturnedLines(h.id, p.cents),
          createdAt: now,
        });
      }
      const saved: HoldRow = {
        ...h,
        amountCents: h.amountCents - p.cents,
        status: p.whole ? "released" : "held",
      };
      // Points back in proportion to what is released (D-159); all of them when the hold ends.
      saved.pointsReturned = await returnPoints(
        tx,
        h,
        pointsBackBeforeCharge(h, p.cents),
        p.whole ? `return:${h.id}:release` : `return:${h.id}:part:${input.idempotencyKey}`,
        now,
      );
      await tx.saveHold(saved);
      await emit(tx, deps.now, walletPaymentsEvents["hold.released"], {
        data: {
          holdId: h.id,
          userId: h.userId,
          refType: h.refType,
          refId: h.refId,
          amountCents: p.cents,
        },
        correlationId,
        idempotencyKey: `hold.released:${h.id}:${input.idempotencyKey}`,
      });
      return { holdId: h.id, releasedCents: p.cents };
    },
  });
}

/**
 * Voids a hold's whole authorisation at Stripe: a whole release of a PIN hold or a link
 * authorisation, or a refund before the charge of a link authorisation (src/refunds.ts). Stripe
 * refuses to cancel a PaymentIntent it already cancelled (400 `payment_intent_unexpected_state`), as
 * it does every uncaptured authorisation about 7 days after it was made (D-165). So a refusal is
 * read first: cancelled at Stripe, the money is already back with the customer, and the void is
 * recorded exactly as if Stripe had cancelled it now (the D-152 amendment, the owner 2026-12-08:
 * same state, events and points back). Anything else keeps its refusal, thrown as Stripe's error
 * (or CONFLICT when the read finds the authorisation alive); each caller maps it as before.
 *
 * Never for a booking's PIN hold (review H1): `capture` charges it off-session after its lapse
 * (D-089 item 3) under a new PaymentIntent, so a charge whose write was lost, or that races this
 * call, leaves the original reading `canceled` while the customer has paid. Its refusal stays.
 */
export async function voidAuthorisation(
  deps: Deps,
  h: HoldRow,
  idempotencyKey: string,
  correlationId: string,
): Promise<void> {
  const id = h.stripePaymentIntentId ?? "";
  try {
    await deps.stripe.cancelPaymentIntent(id, idempotencyKey);
    return;
  } catch (error) {
    if (!(error instanceof StripeError) || error.failure !== "invalid") throw error;
    if (chargedOffSessionAfterLapse(h)) throw error;
  }
  const pi = await deps.stripe.getPaymentIntent(id);
  if (pi.status !== "canceled") throw refuse("CONFLICT");
  const log = deps.logger(correlationId);
  if (pi.cancellationReason === "automatic") {
    // Nothing is lost (the customer's money went back), but the order outlived its
    // authorisation: ops look (the hold id only).
    log.warn("void of an authorisation that lapsed", {
      code: "release_after_lapse",
      holdId: h.id,
    });
  } else {
    // Cancelled otherwise (our own earlier cancel whose write was lost): recorded now (review N2).
    log.info("void of an authorisation already cancelled", {
      code: "release_after_cancel",
      holdId: h.id,
    });
  }
}

/**
 * Gives a part or all of a payment back to its card, once, however late it is asked again (D-243).
 * Stripe forgets an idempotency key after 24 hours, while order-booking asks again until it is
 * answered; a refusal records nothing here, so a first try cannot be told from a late one. So
 * Stripe is always asked first which refunds the payment has:
 * - one with this `refundId` (metadata `refund_id`; what tells two refunds of one amount apart) is
 *   this refund, made by an earlier try: nothing is sent;
 * - one that failed or was cancelled gave nothing back, so it is sent again, under a key of its own
 *   (the first key answers with the failed one for 24 hours);
 * - no answer, whatever the reason: nothing is sent, and the caller may ask again (UNAVAILABLE).
 *   Stripe refusing the question is logged at error, unlike an outage: it may not pass by itself;
 * - one of this amount under the marking used before D-243 (`markedBefore`, the hold's id, the same
 *   for every part of it) may or may not be this one: nothing is sent, refused for good, staff look.
 *   shortcut: this last one can go once no payment from before D-243 can still be given back.
 * The key still stops two tries at the same moment, which both find nothing.
 */
export async function refundOnce(
  deps: Deps,
  input: {
    paymentIntentId: string;
    amountCents: number;
    refundId: string;
    idempotencyKey: string;
    markedBefore?: string;
    /** For the log: the hold given back. */
    holdId?: string | undefined;
  },
  correlationId: string,
): Promise<void> {
  const { paymentIntentId, amountCents, refundId, idempotencyKey, markedBefore, holdId } = input;
  const log = deps.logger(correlationId);
  let all;
  try {
    all = await deps.stripe.refundsOn(paymentIntentId);
  } catch (error) {
    if (!(error instanceof StripeError)) throw error;
    if (error.failure !== "unavailable") {
      const { failure, stripeCode } = error;
      log.error("refunds not readable", {
        code: "refunds_not_readable",
        failure,
        stripeCode,
        holdId,
      });
    }
    throw refuse("UNAVAILABLE");
  }
  const gaveNothing = (r: StripeRefund) => r.status === "failed" || r.status === "canceled";
  const ours = all.filter((r) => r.refundId === refundId);
  const undone = ours.filter(gaveNothing);
  const made = ours.find((r) => !gaveNothing(r));
  if (made === undefined) {
    const maybe = (r: StripeRefund) =>
      r.refundId === markedBefore && r.amountCents === amountCents && !gaveNothing(r);
    if (markedBefore !== undefined && all.some(maybe)) {
      log.error("refund may be made already", { code: "refund_maybe_made", holdId });
      throw new StripeError("invalid", "refund_maybe_made");
    }
    await deps.stripe.createRefund({
      paymentIntentId,
      amountCents,
      idempotencyKey:
        undone.length === 0 ? idempotencyKey : `${idempotencyKey}:again-${String(undone.length)}`,
      refundId,
    });
    return;
  }
  if (made.amountCents !== amountCents) {
    // Never a second one, nor the wrong amount recorded: as Stripe refuses the key while it lasts.
    log.error("refund made for another amount", { code: "refund_amount_differs", holdId });
    throw new StripeError("invalid", "refund_amount_differs");
  }
  log.info("refund already made", { code: "refund_already_made", holdId });
}

/** Points spent on the order come back as points (D-089 item 6). Returns the hold's new total. */
export async function returnPoints(
  tx: Tx,
  h: HoldRow,
  points: number,
  entryKey: string,
  now: Date,
): Promise<number> {
  if (points <= 0) return h.pointsReturned;
  const fresh = await tx.insertPoints({
    id: await stableId(`points:${entryKey}`),
    userId: h.userId,
    kind: "return",
    points,
    refType: h.refType,
    refId: h.refId,
    entryKey,
    availableAt: now,
    createdAt: now,
  });
  return fresh ? h.pointsReturned + points : h.pointsReturned;
}

/**
 * The vendor is paid for prepared items after an over-cap cancel (§6, D-022): refund_expense →
 * vendor_payable, once per order, bounded by what the order held (the items subtotal is not known
 * to the wallet before a charge; docs/overnight/step-12-decisions.md).
 */
export async function compensateVendor(
  deps: Deps,
  input: {
    refType: RefType;
    refId: string;
    vendorId: string;
    amountCents: number;
    reasonKind: "over_cap_cancel" | "no_courier";
    idempotencyKey: string;
  },
  _correlationId: string,
) {
  // shortcut: `no_courier` (D-241) is in the contract and refused here, as `refund` refuses it, until
  // the database takes it as a refund reason: the store is never paid while the customer is not.
  if (input.reasonKind === "no_courier") throw refuse("VALIDATION_FAILED");
  return keyedWrite(deps, {
    method: "compensateVendor",
    input: { ...input },
    work: async (tx) => {
      const holds = (await tx.holdsFor(input.refType, input.refId, true)).filter(
        (h) => h.part === "order",
      );
      const order = holds.at(-1);
      if (order === undefined) throw refuse("NOT_FOUND");
      if (input.amountCents > order.heldCents) throw refuse("REFUND_EXCEEDS_PAID");
      const compensationId = await stableId(`compensation:${input.refType}:${input.refId}`);
      const posted = await tx.post({
        id: compensationId,
        kind: "vendor_compensation",
        refType: input.refType,
        refId: input.refId,
        entryKey: `compensation:${input.refType}:${input.refId}:order`,
        lines: compensationLines(input.vendorId, input.amountCents),
        createdAt: new Date(deps.now()),
      });
      if (!posted) throw refuse("CONFLICT");
      return { compensationId, amountCents: input.amountCents };
    },
  });
}

/** No customer balance (D-089): always zero. Kept until the contract change removes it. */
export function getBalance(): Promise<{ balanceCents: number; availableCents: number }> {
  return Promise.resolve({ balanceCents: 0, availableCents: 0 });
}

/** Top-ups are gone (D-089): the top-up limit is zero. Kept until the contract change removes it. */
export function createTopUpLink(): Promise<never> {
  return Promise.reject(refuse("LIMIT_EXCEEDED"));
}

/**
 * Closing a wallet (D-089): there is no balance, so nothing is refunded and no remainder exists;
 * an open card hold still refuses (an order in flight). Kept until the contract change removes it.
 * Removing the saved cards and cancelling the points happens on `user.closed` (src/privacy.ts).
 */
export async function closeWallet(deps: Deps, input: { userId: string }) {
  const open = await deps.store.tx(SYSTEM, (tx) => tx.openHoldCount(input.userId));
  if (open > 0) throw refuse("OPEN_HOLDS");
  return { refundedCents: 0, remainderCents: 0 };
}

/** The customer's Dovo Points: arrived and still arriving (the Vault page, step 14). */
export async function pointsOf(deps: Deps, userId: string) {
  return deps.store.tx(SYSTEM, (tx) => tx.pointsBalance(userId, new Date(deps.now())));
}

/**
 * When points taken back count: with the earned points while those have not arrived yet (they are
 * cancelled first, §6), else at once (the balance may go below zero; later earnings fill it).
 */
export function clawbackAt(h: HoldRow, now: Date): Date {
  const arrives =
    h.capturedAt === undefined ? 0 : +h.capturedAt + POINTS_RULES.arriveAfterDays * DAY_MS;
  return new Date(Math.max(+now, arrives));
}
