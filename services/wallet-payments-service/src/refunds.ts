import {
  PERSON_DECIDED_REFUNDS,
  SETTINGS_DEFAULTS,
  walletPaymentsEvents,
} from "@heydovo/contracts";
import type { RefType, RefundReasonKind } from "@heydovo/contracts";
import type { z } from "zod";

import { DAY_MS, emit, keyedWrite, stableId, SYSTEM } from "./deps";
import type { Deps } from "./deps";
import { ACCOUNT, linkReturnedLines, refundLines } from "./ledger";
import type { Line } from "./ledger";
import { POINT_CENTS, pointsBackBeforeCharge, pointsBackOnRefund } from "./points";
import { clawbackAt, refundOnce, returnPoints, voidAuthorisation } from "./payments";
import { refuse } from "./refuse";
import type { HoldRow, Part } from "./store";
import { StripeError } from "./stripe";

/**
 * Refunds (docs/ALGORITHMS.md §12, §20; D-026, D-038, D-089 item 6). Money goes back only to the
 * card that paid, never to a balance, and never more than was held or charged for the ref. A refund
 * a person decided carries staff approval ids, redeemed with auth-security before anything moves.
 * Before the charge a card hold is simply reduced or released (it costs the customer nothing).
 * Points spent on the order come back as points; points the order earned are taken back.
 */

type Reason = z.infer<typeof RefundReasonKind>;

export interface RefundInput {
  refType: RefType;
  refId: string;
  amountCents: number;
  reasonKind: Reason;
  reason: string;
  itemId?: string | undefined;
  /** Only this payment is given back (D-223); absent: the whole ref, whichever part paid. */
  part?: Part | undefined;
  evidenceKeys?: string[] | undefined;
  approvalIds?: string[] | undefined;
  idempotencyKey: string;
}

/** Each refund entrypoint's reasons (WALLET_ENTRYPOINTS: each refuses the other's). */
export const ORDER_BOOKING_REASONS: readonly Reason[] = [
  "customer_cancelled",
  "vendor_declined",
  "auto_cancelled",
  "delivery_failed",
  "substitution_refused",
  "item_issue",
  "over_cap_cancel",
  "over_cap_pickup",
  "no_courier",
  "no_courier_pickup",
  "dispute_outcome",
];
export const ADMIN_REASONS: readonly Reason[] = ["goodwill", "other"];

/** What is left to give back on a hold: the charge not yet refunded, or the hold not yet released. */
const leftOn = (h: HoldRow): number =>
  h.status === "captured"
    ? h.capturedCents - h.refundedCents
    : h.status === "held"
      ? h.amountCents
      : 0;

interface Piece {
  holdId: string;
  cents: number;
  /** The hold as it was when Stripe was asked: the work refuses if it moved since. */
  status: HoldRow["status"];
  left: number;
}

export async function refund(
  deps: Deps,
  input: RefundInput,
  correlationId: string,
  allowed: readonly Reason[],
) {
  if (!allowed.includes(input.reasonKind)) throw refuse("VALIDATION_FAILED");
  const photo = SETTINGS_DEFAULTS.photoRefunds;
  return keyedWrite(deps, {
    method: "refund",
    input: { ...input },
    prepare: async () => {
      const now = new Date(deps.now());
      const pre = await deps.store.tx(SYSTEM, async (tx) => {
        const holds = (await tx.holdsFor(input.refType, input.refId)).filter(
          (h) => input.part === undefined || h.part === input.part,
        );
        const userId = holds[0]?.userId;
        return {
          holds,
          // A person's goodwill can be given more than once: only its own key repeats it.
          earlier: ADMIN_REASONS.includes(input.reasonKind)
            ? undefined
            : (await tx.refundsFor(input.refType, input.refId)).find(
                (r) =>
                  r.reasonKind === input.reasonKind &&
                  (r.itemId ?? null) === (input.itemId ?? null) &&
                  (r.part ?? null) === (input.part ?? null),
              ),
          window:
            userId === undefined || input.reasonKind !== "item_issue"
              ? undefined
              : await tx.photoRefundsSince(userId, new Date(+now - photo.windowDays * DAY_MS)),
        };
      });
      // Idempotent per (ref, reason, item, part) (§20): the same refund asked again under a new key
      // answers the first one and moves nothing. Another amount is another refund: never answered
      // with the first one, which would leave the customer short without a word (D-223).
      if (pre.earlier !== undefined && pre.earlier.amountCents !== input.amountCents) {
        deps.logger(correlationId).error("refund_conflict", {
          refType: input.refType,
          refId: input.refId,
          reason: input.reasonKind,
        });
        throw refuse("CONFLICT");
      }
      if (pre.earlier !== undefined) {
        // The same amount under a new key: a repeat, or a second refund the caller did not tell
        // apart (no item, no part). Nothing moves either way, so it is never silent.
        deps.logger(correlationId).warn("refund_repeated", {
          refType: input.refType,
          refId: input.refId,
          reason: input.reasonKind,
        });
        return {
          earlier: pre.earlier.id,
          pieces: [] as Piece[],
          userId: pre.earlier.userId,
          refundId: pre.earlier.id,
        };
      }
      const live = pre.holds.filter((h) => h.status !== "released");
      const first = pre.holds[0];
      if (first === undefined) throw refuse("NOT_FOUND");
      const available = live.reduce((sum, h) => sum + leftOn(h), 0);
      if (input.amountCents > available) throw refuse("REFUND_EXCEEDS_PAID");

      if (pre.window !== undefined) {
        const count = pre.window.count + 1;
        const cents = pre.window.cents + input.amountCents;
        if (count > photo.maxCount || cents > photo.maxCents) {
          // Above the automatic limit nothing moves: staff decide, never an automatic no (D-038).
          await deps.store.tx(
            SYSTEM,
            (tx) =>
              emit(tx, deps.now, walletPaymentsEvents["refund.review_required"], {
                data: {
                  userId: first.userId,
                  refType: input.refType,
                  refId: input.refId,
                  ...(input.itemId === undefined ? {} : { itemId: input.itemId }),
                  amountCents: input.amountCents,
                  countInWindow: count,
                  centsInWindow: cents,
                },
                correlationId,
                idempotencyKey: `refund.review_required:${input.idempotencyKey}`,
              }),
            "write",
          );
          throw refuse("REVIEW_REQUIRED");
        }
      }
      if ((PERSON_DECIDED_REFUNDS as readonly string[]).includes(input.reasonKind)) {
        // The contract requires the ids; auth-security says yes only for exactly this refund (§20).
        await deps.auth.redeemStaffApprovals(
          {
            approvalIds: input.approvalIds ?? [],
            bound: {
              action: "refund",
              refType: input.refType,
              refId: input.refId,
              amountCents: input.amountCents,
            },
            idempotencyKey: input.idempotencyKey,
          },
          correlationId,
        );
      }

      const refundId = await stableId(`refund:${input.idempotencyKey}`);
      const pieces: Piece[] = [];
      let rest = input.amountCents;
      for (const h of live) {
        if (rest === 0) break;
        const cents = Math.min(rest, leftOn(h));
        if (cents === 0) continue;
        rest -= cents;
        try {
          if (h.status === "captured" || h.kind === "link") {
            await refundOnce(
              deps,
              {
                paymentIntentId: h.stripePaymentIntentId ?? "",
                amountCents: cents,
                idempotencyKey: `wallet:refund:${refundId}:${h.id}`,
                refundId,
                holdId: h.id,
              },
              correlationId,
            );
          } else if (cents === h.amountCents && h.kind === "link_auth") {
            // order-booking gives a link-paid order back by refund, before the charge too: a link
            // authorisation Stripe already let lapse is recorded as voided (D-152 amendment).
            await voidAuthorisation(deps, h, `wallet:refund-cancel:${h.id}`, correlationId);
          } else if (cents === h.amountCents) {
            await deps.stripe.cancelPaymentIntent(
              h.stripePaymentIntentId ?? "",
              `wallet:refund-cancel:${h.id}`,
            );
          }
        } catch (error) {
          // Made for another amount: no later try can put that right, so it is refused for good and
          // staff look (`refundOnce` logged it).
          if (error instanceof StripeError && error.stripeCode === "refund_amount_differs")
            throw refuse("CONFLICT");
          // A refund Stripe refuses is ours to look at, never the customer's: nothing recorded. A
          // retry with the same key first asks Stripe whether it was made (`refundOnce`).
          throw refuse("UNAVAILABLE");
        }
        pieces.push({ holdId: h.id, cents, status: h.status, left: leftOn(h) });
      }
      return { earlier: undefined, pieces, userId: first.userId, refundId };
    },
    work: async (tx, p) => {
      if (p.earlier !== undefined) {
        const row = (await tx.refundsFor(input.refType, input.refId)).find(
          (r) => r.id === p.earlier,
        );
        return {
          refundId: p.refundId,
          refundedCents: row?.amountCents ?? 0,
          destination: "card" as const,
        };
      }
      const now = new Date(deps.now());
      let pointsBack = 0;
      for (const piece of p.pieces) {
        const h = await tx.hold(piece.holdId, true);
        // The hold moved between Stripe and here (a charge at the same moment): try again.
        if (h?.status !== piece.status || leftOn(h) !== piece.left) throw refuse("UNAVAILABLE");
        const saved: HoldRow = { ...h };
        if (h.status === "captured") {
          const charged = await tx.linesOf(`charge:${h.refType}:${h.refId}:${h.part}`);
          const reversedBefore: Line[] = [];
          for (const earlier of await tx.refundsFor(h.refType, h.refId)) {
            reversedBefore.push(...(await tx.linesOf(`refund:${earlier.id}:${h.id}`)));
          }
          await tx.post({
            id: await stableId(`tx:${p.refundId}:${h.id}`),
            kind: "refund",
            refType: h.refType,
            refId: h.refId,
            entryKey: `refund:${p.refundId}:${h.id}`,
            lines: refundLines(charged, {
              reason: input.reasonKind,
              refundedBefore: h.refundedCents,
              refundCents: piece.cents,
              chargedCents: h.capturedCents,
              reversedBefore,
            }),
            createdAt: now,
          });
          // The points this charge discounted (its own points line), not the points first
          // approved: some may have come back with a release before it (D-159).
          const inCharge =
            (charged.find((l) => l.account === ACCOUNT.pointsExpense)?.amountCents ?? 0) /
            POINT_CENTS;
          const returnedBeforeCharge = h.pointsUsed - inCharge;
          const back = pointsBackOnRefund({
            chargedCents: h.capturedCents,
            pointsUsed: inCharge,
            refundedBefore: h.refundedCents,
            refundCents: piece.cents,
            returnedBefore: h.pointsReturned - returnedBeforeCharge,
          });
          saved.pointsReturned = await returnPoints(
            tx,
            h,
            back,
            `return:${p.refundId}:${h.id}`,
            now,
          );
          pointsBack += saved.pointsReturned - h.pointsReturned;
          // A refunded order takes back the points it earned, in the same proportion (§6).
          const takeBack = pointsBackOnRefund({
            chargedCents: h.capturedCents,
            pointsUsed: h.pointsEarned,
            refundedBefore: h.refundedCents,
            refundCents: piece.cents,
            returnedBefore: h.pointsClawedBack,
          });
          if (takeBack > 0) {
            await tx.insertPoints({
              id: await stableId(`points:clawback:${p.refundId}:${h.id}`),
              userId: h.userId,
              kind: "clawback",
              points: -takeBack,
              refType: h.refType,
              refId: h.refId,
              entryKey: `clawback:${p.refundId}:${h.id}`,
              availableAt: clawbackAt(h, now),
              createdAt: now,
            });
            saved.pointsClawedBack = h.pointsClawedBack + takeBack;
          }
          saved.refundedCents = h.refundedCents + piece.cents;
        } else {
          if (h.kind === "link") {
            await tx.post({
              id: await stableId(`tx:${p.refundId}:${h.id}`),
              kind: "link_returned",
              refType: h.refType,
              refId: h.refId,
              entryKey: `refund:${p.refundId}:${h.id}`,
              lines: linkReturnedLines(h.id, piece.cents),
              createdAt: now,
            });
          }
          saved.amountCents = h.amountCents - piece.cents;
          if (saved.amountCents === 0) saved.status = "released";
          // Points back in proportion to what the hold gives back (D-159); all when it ends.
          saved.pointsReturned = await returnPoints(
            tx,
            h,
            pointsBackBeforeCharge(h, piece.cents),
            `return:${p.refundId}:${h.id}`,
            now,
          );
          pointsBack += saved.pointsReturned - h.pointsReturned;
        }
        await tx.saveHold(saved);
      }
      const firstHold = p.pieces[0]?.holdId ?? "";
      await tx.insertRefund({
        id: p.refundId,
        holdId: firstHold,
        userId: p.userId,
        refType: input.refType,
        refId: input.refId,
        itemId: input.itemId,
        part: input.part,
        reasonKind: input.reasonKind,
        amountCents: input.amountCents,
        pointsReturned: pointsBack,
        createdAt: now,
      });
      await emit(tx, deps.now, walletPaymentsEvents["refund.issued"], {
        data: {
          refundId: p.refundId,
          userId: p.userId,
          refType: input.refType,
          refId: input.refId,
          amountCents: input.amountCents,
          destination: "card",
          reasonKind: input.reasonKind,
        },
        correlationId,
        idempotencyKey: `refund.issued:${p.refundId}`,
      });
      return {
        refundId: p.refundId,
        refundedCents: input.amountCents,
        destination: "card" as const,
      };
    },
  });
}
