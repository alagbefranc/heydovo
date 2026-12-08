import type { CaptureSplits, RefundReasonKind } from "@heydovo/contracts";
import { remoteCode } from "@heydovo/sdk";
import type { z } from "zod";

import { SYSTEM } from "./deps";
import type { Deps } from "./deps";
import { cardShare, commissionOf } from "./money";
import type { OrderRow, Settlement } from "./store";

/**
 * Money steps (docs/ALGORITHMS.md §6, §12): decided inside the transaction that changes the order
 * (recorded as `settlements`), taken by the wallet after commit with an idempotency key per step,
 * so a crash or a lost answer is retried by the sweep and never taken twice. This service never
 * moves money itself; it asks the wallet by RPC.
 */

type Reason = z.infer<typeof RefundReasonKind>;

/**
 * Gives `orderCents` of the order's value back: a smaller hold (before the charge), or a refund to
 * the card. On an order paid partly with points the card gets its share (`cardShare`, D-159), and
 * the wallet returns the points in the same proportion. `"all"` is everything left of the order
 * (its total as it stands), said by the callers that end it: never guessed from an amount, since an
 * item's removal lowers the total before it gives the item back. On a points order before the
 * charge it is the whole hold, whatever is left on it (which can be a cent above the total's share
 * after earlier partial releases); what the customer is told is still the total's share.
 */
export function giveBack(
  order: OrderRow,
  given: number | "all",
  reasonKind: Reason,
  reason: string,
  tag: string,
  approvalIds?: string[],
): Settlement[] {
  const orderCents = given === "all" ? order.totals.totalCents : given;
  const amountCents = cardShare(order, orderCents);
  if (amountCents <= 0) return [];
  const key = `${order.id}:${tag}`;
  // Before the charge a hold is only made smaller (§12: costs the customer nothing); once charged
  // (completed, or paid by link) it is a refund to the card, with staff approvals when a person
  // decided it (a dispute outcome, §20).
  const charged = order.status === "COMPLETED" || order.paidByLink;
  if (order.holdId !== undefined && !charged) {
    // Everything left of an order paid partly with points: the hold released whole, never by an
    // amount. Each piece's share is rounded down, so after an earlier partial release the shares
    // can fall a cent short of the hold, and the wallet ends a hold (cancels its authorisation,
    // gives the points back) only when the release is the whole of it.
    if (order.pointsUsed > 0 && given === "all") {
      return [{ key, kind: "release", holdId: order.holdId }];
    }
    return [{ key, kind: "release", holdId: order.holdId, amountCents }];
  }
  if (charged) {
    return [{ key, kind: "refund", amountCents, reasonKind, reason, approvalIds }];
  }
  return [];
}

/**
 * The agreed extra (D-022) back to the customer when the courier never comes or the order is
 * cancelled: its card hold released whole, or its link payment refunded.
 */
export function giveBackExtra(order: OrderRow, reasonKind: Reason, reason: string): Settlement[] {
  const extra = order.overCap;
  if (extra?.extraPaid !== true) return [];
  if (extra.extraByLink === true) {
    return [
      {
        key: `${order.id}:refund-extra`,
        kind: "refund",
        amountCents: extra.extraCents,
        reasonKind,
        reason,
      },
    ];
  }
  if (extra.extraHoldId === undefined) return [];
  return [{ key: `${order.id}:release-extra`, kind: "release", holdId: extra.extraHoldId }];
}

/** The capture lines for `order`'s hold as it stands (§3, §6): they add up to its total. */
export function splitsOf(
  order: OrderRow,
  part: { items: boolean; service: boolean; delivery: boolean },
): z.input<typeof CaptureSplits> {
  const t = order.totals;
  const items = part.items ? t.itemsSubtotalCents : 0;
  const delivery = part.delivery ? t.deliveryFeeCents : 0;
  const service = part.service ? t.serviceFeeCents : 0;
  const deliveryTax = part.delivery ? order.deliveryFeeTaxCents : 0;
  const serviceTax = part.service ? t.feesTaxCents - order.deliveryFeeTaxCents : 0;
  return {
    vendorId: order.vendorId,
    itemsSubtotalCents: items,
    // The vendor remits item tax until the marketplace-facilitator answer (§3 [CONFIRM]).
    vendorCollectedTaxCents: part.items ? t.itemsTaxCents : 0,
    platformRemittedItemsTaxCents: 0,
    commissionBps: order.commissionBps,
    commissionCents: commissionOf(items, order.commissionBps),
    serviceFeeCents: service,
    feesTaxCents: deliveryTax + serviceTax,
    deliveryFeeShownCents: delivery,
    ...(part.delivery && order.deliveryBookedFeeCents !== undefined
      ? {
          // The extra the customer paid has its own hold: this hold's share of the booked fee.
          deliveryBookedFeeCents: Math.max(
            0,
            order.deliveryBookedFeeCents -
              (order.overCap?.extraPaid === true ? order.overCap.extraCents : 0),
          ),
          deliveryProvider: order.deliveryProvider,
        }
      : {}),
  };
}

/**
 * The charge at completion (§5, §6): the order's hold (a card hold, or a link payment's hold in
 * `user_hold`), and the agreed extra's own hold. A link payment's hold id may not be known yet
 * (`hold.created`): the step then waits for it.
 */
export function captureAll(order: OrderRow): Settlement[] {
  const out: Settlement[] = [];
  if (order.holdId !== undefined || order.paidByLink) {
    out.push({
      key: `${order.id}:capture`,
      kind: "capture",
      holdId: order.holdId,
      part: "order",
      splits: splitsOf(order, { items: true, service: true, delivery: true }),
    });
  }
  const extra = order.overCap;
  if (extra?.extraPaid === true) {
    out.push({
      key: `${order.id}:capture-extra`,
      kind: "capture",
      holdId: extra.extraHoldId,
      part: "delivery_extra",
      splits: {
        vendorId: order.vendorId,
        itemsSubtotalCents: 0,
        vendorCollectedTaxCents: 0,
        platformRemittedItemsTaxCents: 0,
        commissionBps: order.commissionBps,
        commissionCents: 0,
        serviceFeeCents: 0,
        feesTaxCents: 0,
        deliveryFeeShownCents: extra.extraCents,
        deliveryBookedFeeCents: extra.extraCents,
        ...(order.deliveryProvider === undefined
          ? {}
          : { deliveryProvider: order.deliveryProvider }),
      },
    });
  }
  return out;
}

/**
 * A definite refusal that sending again cannot change (a 4xx answer other than 429), as opposed
 * to an outage, a timeout or a rate limit, which pass.
 */
export function refusedForGood(error: unknown): string | undefined {
  const remote = remoteCode(error);
  if (remote === undefined || remote.status < 400 || remote.status >= 500) return undefined;
  return remote.status === 429 ? undefined : remote.code;
}

/**
 * Takes every undone step of the order, in order; stops at the first failure that may pass (retried
 * later). A step refused for good is marked done and `refused`, ops are told, and the rest go on,
 * so one refusal never holds back the customer's money.
 */
export async function settle(deps: Deps, orderId: string, correlationId: string): Promise<void> {
  const order = await deps.store.tx(SYSTEM, (tx) => tx.order(orderId));
  if (order === undefined) return;
  const log = deps.logger(correlationId);
  const call = { correlationId, retry: "same-key-once" as const };
  for (const step of order.settlements) {
    // A booking's marker only (src/bookings.ts); never an order's.
    if (step.done === true || step.kind === "slot_check") continue;
    let refused = false;
    try {
      const idempotencyKey = step.key;
      switch (step.kind) {
        case "release":
          await deps.clients.wallet.release(
            {
              holdId: step.holdId,
              ...(step.amountCents === undefined ? {} : { amountCents: step.amountCents }),
              idempotencyKey,
            },
            call,
          );
          break;
        case "capture": {
          const holdId =
            step.holdId ??
            (step.part === "delivery_extra" ? order.overCap?.extraHoldId : order.holdId);
          if (holdId === undefined) {
            // A link payment's hold not reported yet: taken when `hold.created` arrives.
            log.info("capture waits for its hold", { orderId: order.id });
            return;
          }
          await deps.clients.wallet.capture({ holdId, splits: step.splits, idempotencyKey }, call);
          break;
        }
        case "refund":
          await deps.clients.wallet.refund(
            {
              refType: "order",
              refId: order.id,
              amountCents: step.amountCents,
              reasonKind: step.reasonKind,
              reason: step.reason,
              ...(step.approvalIds === undefined ? {} : { approvalIds: step.approvalIds }),
              idempotencyKey,
            },
            call,
          );
          break;
        case "compensate":
          await deps.clients.wallet.compensateVendor(
            {
              refType: "order",
              refId: order.id,
              vendorId: order.vendorId,
              amountCents: step.amountCents,
              reasonKind: "over_cap_cancel",
              idempotencyKey,
            },
            call,
          );
          break;
        case "cancel_delivery":
          await deps.clients.delivery.cancel({ deliveryId: step.deliveryId, idempotencyKey }, call);
          break;
      }
    } catch (error) {
      const code = refusedForGood(error);
      if (code === undefined) {
        log.warn("settlement pending", { orderId: order.id, step: step.kind });
        return;
      }
      log.error("settlement refused", { orderId: order.id, step: step.kind, code });
      refused = true;
    }
    await deps.store.tx(
      SYSTEM,
      async (tx) => {
        const fresh = await tx.order(order.id, true);
        const mine = fresh?.settlements.find((s) => s.key === step.key);
        if (fresh === undefined || mine === undefined) return;
        mine.done = true;
        if (refused) mine.refused = true;
        // An approval id is one-use proof (§20): not kept once the wallet has it.
        if (mine.kind === "refund") delete mine.approvalIds;
        await tx.saveOrder(fresh);
      },
      "write",
    );
  }
}
