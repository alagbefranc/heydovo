import type { CaptureSplits, RefundReasonKind } from "@heydovo/contracts";
import { remoteCode } from "@heydovo/sdk";
import type { z } from "zod";

import { courierToCancel } from "./courier";
import { SYSTEM } from "./deps";
import type { Deps } from "./deps";
import { cardShare, commissionOf } from "./money";
import { answered, heldBack, untaken } from "./retry";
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
 * `about.itemId`: the order line given back, so each item's refund is its own at the wallet (D-223).
 */
export function giveBack(
  order: OrderRow,
  given: number | "all",
  reasonKind: Reason,
  reason: string,
  tag: string,
  about: { approvalIds?: string[]; itemId?: string } = {},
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
    return [{ key, kind: "refund", amountCents, reasonKind, reason, ...about }];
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
        part: "delivery_extra",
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
 * How long a cancelled order's unknown courier is looked for (D-239). delivery-service itself stops
 * asking Uber 50 minutes after the booking, so past this no answer will come: the step ends as a
 * refusal does, and staff are told to look by hand (src/alerts.ts). A courier we know has no such
 * end: it is cancelled whenever delivery-service answers.
 */
const SEARCH_FOR_MS = 2 * 60 * 60_000;

const searchedOut = (step: Settlement, now: number): string | undefined =>
  step.kind === "cancel_delivery" &&
  step.quoteId !== undefined &&
  step.since !== undefined &&
  now - Date.parse(step.since) >= SEARCH_FOR_MS
    ? "courier_not_found_in_time"
    : undefined;

/** Changes the steps of one order or booking under its lock; `change` says whether it did. */
export async function withSteps(
  deps: Deps,
  refType: "order" | "booking",
  refId: string,
  change: (steps: Settlement[]) => boolean,
): Promise<void> {
  await deps.store.tx(
    SYSTEM,
    async (tx) => {
      if (refType === "order") {
        const order = await tx.order(refId, true);
        if (order !== undefined && change(order.settlements)) await tx.saveOrder(order);
      } else {
        const booking = await tx.booking(refId, true);
        if (booking !== undefined && change(booking.settlements)) await tx.saveBooking(booking);
      }
    },
    "write",
  );
}

/**
 * A step that could not be taken now keeps since when (src/retry.ts), for the sweep's next try and
 * for staff. Best effort: unsaved, it is only tried again sooner.
 */
export async function holdBack(
  deps: Deps,
  refType: "order" | "booking",
  refId: string,
  key: string,
  correlationId: string,
): Promise<void> {
  await withSteps(deps, refType, refId, (steps) => heldBack(steps, key, deps.now())).catch(() => {
    deps.logger(correlationId).warn("settlement wait not saved", { refType, refId });
  });
}

/**
 * Takes every undone step of the order, in order; stops at the first failure that may pass (tried
 * again by the sweep, src/retry.ts). A step refused for good is never asked again and staff are
 * told (src/alerts.ts); the rest go on, so one refusal never holds back the customer's money.
 */
export async function settle(deps: Deps, orderId: string, correlationId: string): Promise<void> {
  const order = await deps.store.tx(SYSTEM, (tx) => tx.order(orderId));
  if (order === undefined) return;
  const log = deps.logger(correlationId);
  const call = { correlationId, retry: "same-key-once" as const };
  for (const step of order.settlements) {
    if (!untaken(step)) continue;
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
            await holdBack(deps, "order", order.id, step.key, correlationId);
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
              ...(step.itemId === undefined ? {} : { itemId: step.itemId }),
              ...(step.part === undefined ? {} : { part: step.part }),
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
              reasonKind: step.reasonKind ?? "over_cap_cancel",
              idempotencyKey,
            },
            call,
          );
          break;
        case "cancel_delivery": {
          const deliveryId =
            step.quoteId === undefined
              ? step.deliveryId
              : await courierToCancel(deps, order, step.quoteId, correlationId);
          if (deliveryId === undefined) break; // none was booked
          await deps.clients.delivery.cancel({ deliveryId, idempotencyKey }, call);
          break;
        }
      }
    } catch (error) {
      const code = refusedForGood(error) ?? searchedOut(step, deps.now());
      if (code === undefined) {
        log.warn("settlement pending", { orderId: order.id, step: step.kind });
        await holdBack(deps, "order", order.id, step.key, correlationId);
        // A courier that cannot be found or cancelled yet holds back no money recorded after it.
        if (step.kind === "cancel_delivery") continue;
        return;
      }
      log.error("settlement refused", { orderId: order.id, step: step.kind, code });
      refused = true;
    }
    await withSteps(deps, "order", order.id, (steps) => {
      const mine = steps.find((s) => s.key === step.key);
      if (mine === undefined) return false;
      // Our own booking named the courier meanwhile (src/courier.ts): this answer was to a search
      // that did not know it, so the step stays to be taken.
      if (
        mine.kind === "cancel_delivery" &&
        step.kind === "cancel_delivery" &&
        mine.quoteId !== step.quoteId
      ) {
        return false;
      }
      return answered(mine, refused, deps.now());
    });
  }
}
