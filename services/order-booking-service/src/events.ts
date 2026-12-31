import {
  authSecurityEvents,
  deliveryServiceEvents,
  EVENTS,
  messagingGatewayEvents,
  orderBookingEvents,
  reviewsDisputesEvents,
  userServiceEvents,
  walletPaymentsEvents,
} from "@heydovo/contracts";
import type { Envelope, EventDef } from "@heydovo/contracts";
import { parseEvent } from "@heydovo/sdk";
import type { z } from "zod";

import { bookingPaid } from "./bookings";
import { lateCancelled } from "./final";
import { extraPaid, lateMoney } from "./courier";
import { emit, remoteCode, Replay, SYSTEM, transition } from "./deps";
import type { Deps } from "./deps";
import { canMove } from "./machine";
import { optedOut } from "./opt-out";
import { complete, withOrder } from "./orders";
import { onUserClosed } from "./privacy";
import { refuse } from "./refuse";
import { giveBack, giveBackExtra, settle } from "./settle";
import type { OrderRow, Tx } from "./store";
import { cardShare, commissionOf, maxPoints, POINT_CENTS } from "./money";

/**
 * The events this service consumes (services/order-booking-service/CLAUDE.md, "Events"). Each is
 * applied once: the handlers check the order's state under its row lock (a redelivered or late
 * event finds nothing left to do), wallet calls carry keys derived from the order, and the event id
 * is recorded in the transaction that makes the handler's change (`withOrder`'s `eventId`), so a
 * crash leaves both or neither; a handler that changes nothing records it when it has finished. No event ever moves money by itself: `pin.verified`
 * only lets the wallet redeem its approval for exactly the bound order, amount and summary.
 * The Worker's queue consumer (src/index.ts) takes them from our inbox and the private lanes.
 */
export const CONSUMED = {
  "pin.verified": authSecurityEvents["pin.verified"],
  "payment.succeeded": walletPaymentsEvents["payment.succeeded"],
  "payment.failed": walletPaymentsEvents["payment.failed"],
  "hold.created": walletPaymentsEvents["hold.created"],
  "delivery.assigned": deliveryServiceEvents["delivery.assigned"],
  "delivery.picked_up": deliveryServiceEvents["delivery.picked_up"],
  "delivery.delivered": deliveryServiceEvents["delivery.delivered"],
  "delivery.failed": deliveryServiceEvents["delivery.failed"],
  "dispute.resolved": reviewsDisputesEvents["dispute.resolved"],
  "user.closed": userServiceEvents["user.closed"],
  "messaging.opted_out": messagingGatewayEvents["messaging.opted_out"],
} as const;

type Type = keyof typeof CONSUMED;
type Data<K extends Type> = z.output<(typeof CONSUMED)[K]["data"]>;
type Handler<K extends Type> = (deps: Deps, data: Data<K>, event: Envelope) => Promise<void>;

const MINUTE = 60_000;

/** CONFIRMED with the acceptance clock started (§5), and the vendor told by `order.confirmed`. */
async function confirm(tx: Tx, deps: Deps, order: OrderRow, correlationId: string) {
  const settings = await deps.settings();
  order.acceptDeadline = new Date(deps.now() + settings.acceptTimeoutMin * MINUTE);
  await transition(tx, deps.now, order, "CONFIRMED", { kind: "system" });
  await emit(tx, deps.now, orderBookingEvents["order.confirmed"], {
    data: {
      orderId: order.id,
      ref: order.ref,
      userId: order.userId,
      vendorId: order.vendorId,
      locationId: order.locationId,
      fulfilment: order.fulfilment,
      totals: order.totals,
      acceptDeadline: order.acceptDeadline.toISOString(),
    },
    actor: { kind: "system" },
    correlationId,
    key: `${order.id}:confirmed`,
  });
}

const HOLD_REFUSED = ["APPROVAL_INVALID", "INSUFFICIENT_FUNDS", "LIMIT_EXCEEDED", "ACCOUNT_FROZEN"];

const HANDLERS: { [K in Type]: Handler<K> } = {
  "user.closed": onUserClosed,
  "messaging.opted_out": optedOut,
  "pin.verified": async (deps, data, event) => {
    if (data.refType === "booking") {
      // A booking's late cancel, confirmed with the PIN on its page (D-166 item 17). A booking is
      // paid by link only, so no other approval of a booking (a final price's, a call-out's) acts.
      if (data.purpose === "late_cancel") {
        await lateCancelled(deps, data, event).catch(ignoreMissing);
      }
      return;
    }
    // An approval made for another purpose (a booking's final price or late cancel, D-169 item 11)
    // never places an order's hold, whatever its amount and hash; absent is an older producer.
    if (data.purpose !== undefined && data.purpose !== "pin_approve") return;
    const order = await deps.store.tx(SYSTEM, (tx) => tx.order(data.refId));
    if (order?.userId !== data.userId) return;
    // The PIN approved the card amount: the summary's total less 100 cents a point used (D-156).
    // Points only on the order's own part, never more than its service fee plus commission
    // (D-089 item 5, §6); anything else confirms nothing.
    const points = data.pointsUsed ?? 0;
    // Points are off until the wallet's partial paths take them right (the owner, 2026-12-07;
    // POINTS_ENABLED): such an approval confirms nothing, so no hold is placed and no money moves.
    if (points > 0 && !deps.pointsEnabled) {
      // The page offers no points, so only a request made by hand carries them: a warning for ops.
      deps.logger(event.correlationId).warn("points_off", { orderId: order.id });
      return;
    }
    const pointsFit =
      points <=
      maxPoints(
        order.totals.serviceFeeCents,
        commissionOf(order.totals.itemsSubtotalCents, order.commissionBps),
      );
    const forOrder =
      order.status === "AWAITING_PAYMENT" &&
      pointsFit &&
      data.amountCents + points * POINT_CENTS === order.paymentPlan.walletCents &&
      data.summaryHash === order.summaryHash;
    const extra = order.overCap;
    const forExtra =
      order.status === "READY" &&
      extra !== undefined &&
      extra.extraPaid !== true &&
      extra.closed !== true &&
      points === 0 &&
      data.amountCents === extra.extraPlan.walletCents &&
      data.summaryHash === extra.extraSummaryHash;
    // Anything else (another amount, another summary, an order that moved on) confirms nothing.
    if (!forOrder && !forExtra) return;
    const part = forOrder ? "order" : "delivery_extra";
    let holdId: string;
    try {
      ({ holdId } = await deps.clients.wallet.hold(
        {
          userId: order.userId,
          refType: "order",
          refId: order.id,
          amountCents: data.amountCents,
          approvalId: data.approvalId,
          part,
          // Exactly as approved (D-156 item 5): the wallet redeems the approval only with this card
          // and these points, both ways, so an absent field stays absent.
          ...(data.savedCardId === undefined ? {} : { savedCardId: data.savedCardId }),
          ...(data.pointsUsed === undefined ? {} : { pointsUsed: data.pointsUsed }),
          idempotencyKey: `${order.id}:hold:${part}`,
        },
        { correlationId: event.correlationId, retry: "same-key-once" },
      ));
    } catch (error) {
      if (!HOLD_REFUSED.includes(remoteCode(error) ?? "")) throw error;
      if (forOrder) {
        await withOrder(
          deps,
          SYSTEM,
          order.id,
          async (tx, locked) => {
            if (locked.status === "AWAITING_PAYMENT") {
              await transition(tx, deps.now, locked, "FAILED", { kind: "system" }, "hold_refused");
            }
          },
          { eventId: event.id },
        );
      }
      return;
    }
    if (forExtra) {
      await extraPaid(deps, order.id, holdId, event.correlationId, event.id);
      return;
    }
    await withOrder(
      deps,
      SYSTEM,
      order.id,
      async (tx, locked) => {
        if (locked.status !== "AWAITING_PAYMENT") {
          if (locked.holdId !== holdId) lateMoney(locked, data.amountCents, holdId, "hold");
          return;
        }
        locked.holdId = holdId;
        // Kept for the refunds: the card gets its share of what goes back (D-159).
        locked.pointsUsed = points;
        await confirm(tx, deps, locked, event.correlationId);
      },
      { eventId: event.id },
    );
    await settle(deps, order.id, event.correlationId);
  },

  "payment.succeeded": async (deps, data, event) => {
    if (data.refType === "booking" && data.method === "link") {
      await bookingPaid(deps, data.refId, data.userId, data.amountCents, undefined, event).catch(
        ignoreMissing,
      );
      return;
    }
    if (data.refType !== "order" || data.method !== "link") return;
    const order = await deps.store.tx(SYSTEM, (tx) => tx.order(data.refId));
    if (order?.userId !== data.userId) return;
    const forOrder =
      order.paymentPlan.linkCents > 0 && data.amountCents === order.paymentPlan.linkCents;
    const extra = order.overCap;
    const forExtra =
      extra !== undefined &&
      extra.extraPlan.linkCents > 0 &&
      data.amountCents === extra.extraPlan.linkCents &&
      // The order's own payment first, while it is the one awaited.
      !(forOrder && order.status === "AWAITING_PAYMENT");
    if (forExtra) {
      // Booked if the choice is still open; refunded if it closed meanwhile.
      await extraPaid(deps, order.id, undefined, event.correlationId, event.id);
      return;
    }
    if (!forOrder) {
      // Nothing of this order costs that: ops look at it (never kept silently, never guessed).
      deps.logger(event.correlationId).error("unmatched payment", {
        orderId: order.id,
        amountCents: data.amountCents,
      });
      return;
    }
    await withOrder(
      deps,
      SYSTEM,
      order.id,
      async (tx, locked) => {
        if (locked.paidByLink) return;
        if (locked.status === "AWAITING_PAYMENT") {
          locked.paidByLink = true;
          await confirm(tx, deps, locked, event.correlationId);
          return;
        }
        // Paid after the order expired, failed or was cancelled: refunded, never kept.
        lateMoney(locked, data.amountCents, undefined, "link");
      },
      { eventId: event.id },
    );
    await settle(deps, order.id, event.correlationId);
  },

  /**
   * A hold the wallet made for this order (§6): a link payment sits in `user_hold:{holdId}` until
   * it is captured at fulfilment, so its id is recorded here (the event carries no `part`: the
   * amount and the order's state tell the order's payment from the extra's). A card hold's id is
   * already known from `wallet.hold`.
   */
  "hold.created": async (deps, data, event) => {
    if (data.refType === "booking") {
      await bookingPaid(deps, data.refId, data.userId, data.amountCents, data.holdId, event).catch(
        ignoreMissing,
      );
      return;
    }
    await withOrder(
      deps,
      SYSTEM,
      data.refId,
      (_tx, order) => {
        if (order.userId !== data.userId) return;
        const extra = order.overCap;
        if (order.holdId === data.holdId || extra?.extraHoldId === data.holdId) return;
        if (
          order.holdId === undefined &&
          order.paymentPlan.linkCents > 0 &&
          data.amountCents === order.paymentPlan.linkCents
        ) {
          order.holdId = data.holdId;
          return;
        }
        if (
          extra !== undefined &&
          extra.extraHoldId === undefined &&
          extra.extraPlan.linkCents > 0 &&
          data.amountCents === extra.extraPlan.linkCents
        ) {
          extra.extraHoldId = data.holdId;
        }
      },
      { eventId: event.id },
    ).catch(ignoreMissing);
    await settle(deps, data.refId, event.correlationId);
  },

  /**
   * The order's own link payment failed for good (its user, its amount): FAILED. Anything else
   * (another user, the extra's amount, a wallet method) changes nothing; the meaning is pinned
   * with wallet-payments-service's step (docs/PENDING.md).
   */
  "payment.failed": async (deps, data, event) => {
    if (data.refType !== "order" || data.method !== "link") return;
    await withOrder(
      deps,
      SYSTEM,
      data.refId,
      async (tx, order) => {
        const own =
          order.userId === data.userId &&
          order.paymentPlan.linkCents > 0 &&
          data.amountCents === order.paymentPlan.linkCents;
        if (own && order.status === "AWAITING_PAYMENT") {
          await transition(tx, deps.now, order, "FAILED", { kind: "system" }, data.reasonCode);
        }
      },
      { eventId: event.id },
    ).catch(ignoreMissing);
  },

  "delivery.assigned": (deps, data, event) => courierStep(deps, data, "COURIER_ASSIGNED", event),
  "delivery.picked_up": (deps, data, event) => courierStep(deps, data, "PICKED_UP", event),
  "delivery.delivered": (deps, data, event) => courierStep(deps, data, "DELIVERED", event),

  /** Never arrived (§12): everything back, delivery and service fees included. */
  "delivery.failed": async (deps, data, event) => {
    await withOrder(
      deps,
      SYSTEM,
      data.orderId,
      async (tx, order) => {
        if (order.status === "READY") {
          await transition(tx, deps.now, order, "COURIER_ASSIGNED", { kind: "system" });
        }
        if (
          !canMove("delivery", order.status, "DELIVERY_FAILED") ||
          order.fulfilment !== "delivery"
        ) {
          return;
        }
        knowCourier(order, data);
        const extraBack = giveBackExtra(order, "delivery_failed", "never arrived");
        // What the customer is told: the card's amount (D-159), and the extra paid on top.
        const refundCents =
          cardShare(order, order.totals.totalCents) +
          (extraBack.length > 0 ? (order.overCap?.extraCents ?? 0) : 0);
        order.settlements.push(
          ...giveBack(order, "all", "delivery_failed", "never arrived", "delivery-failed"),
          ...extraBack,
        );
        await transition(
          tx,
          deps.now,
          order,
          "DELIVERY_FAILED",
          { kind: "system" },
          data.reasonCode,
        );
        await emit(tx, deps.now, orderBookingEvents["order.cancelled"], {
          data: {
            orderId: order.id,
            ref: order.ref,
            by: "system",
            reason: "delivery failed",
            refundCents,
          },
          actor: { kind: "system" },
          correlationId: event.correlationId,
          key: `${order.id}:cancelled`,
        });
      },
      { eventId: event.id },
    ).catch(ignoreMissing);
    await settle(deps, data.orderId, event.correlationId);
  },

  /**
   * A dispute's refund, with the staff approvals it carries (§20). The approvals go straight to
   * the wallet and are never stored here: a failure throws, and the queue redelivers the event
   * with them. Only the done step is recorded, so a redelivery refunds nothing twice.
   */
  "dispute.resolved": async (deps, data, event) => {
    if (data.refType !== "order" || data.refundCents <= 0) return;
    const log = deps.logger(event.correlationId);
    if (data.approvalIds === undefined) {
      // A refund a person decided needs their approvals (§20): ops look at it.
      log.error("dispute refund without approvals", { orderId: data.refId });
      return;
    }
    const order = await deps.store.tx(SYSTEM, (tx) => tx.order(data.refId));
    if (order === undefined) return;
    const key = `${order.id}:dispute:${data.disputeId}`;
    if (order.settlements.some((s) => s.key === key)) return;
    await deps.clients.wallet.refund(
      {
        refType: "order",
        refId: order.id,
        amountCents: data.refundCents,
        reasonKind: "dispute_outcome",
        reason: "dispute outcome",
        approvalIds: data.approvalIds,
        idempotencyKey: key,
      },
      { correlationId: event.correlationId, retry: "same-key-once" },
    );
    await withOrder(
      deps,
      SYSTEM,
      order.id,
      (_tx, locked) => {
        if (locked.settlements.some((s) => s.key === key)) return;
        locked.settlements.push({
          key,
          kind: "refund",
          amountCents: data.refundCents,
          reasonKind: "dispute_outcome",
          reason: "dispute outcome",
          done: true,
        });
      },
      { eventId: event.id },
    );
  },
};

function ignoreMissing(error: unknown): void {
  if (remoteCode(error) !== "NOT_FOUND") throw error;
}

type CourierNews = Data<"delivery.assigned" | "delivery.picked_up" | "delivery.delivered">;

/**
 * An event can come before our own booking's answer, or that answer never (D-239): the courier it
 * names is the order's, so the customer can follow it and a cancellation cancels it.
 */
function knowCourier(order: OrderRow, courier: CourierNews): void {
  if (order.deliveryId !== undefined) return;
  order.deliveryId = courier.deliveryId;
  order.deliveryProvider = courier.provider;
  order.trackingUrl = courier.trackingUrl;
  if (courier.etaAt !== undefined) order.etaAt = new Date(courier.etaAt);
}

const COURIER_CHAIN = ["READY", "COURIER_ASSIGNED", "PICKED_UP", "DELIVERED"] as const;

/**
 * The courier's progress (§5). Out of order is fine: a `delivered` before `picked_up` walks the
 * order through the steps it skipped; a step already passed changes nothing.
 */
async function courierStep(
  deps: Deps,
  courier: CourierNews,
  to: (typeof COURIER_CHAIN)[number],
  event: Envelope,
): Promise<void> {
  const { orderId } = courier;
  await withOrder(
    deps,
    SYSTEM,
    orderId,
    async (tx, order) => {
      if (order.fulfilment !== "delivery") return;
      const at = COURIER_CHAIN.indexOf(order.status as never);
      const target = COURIER_CHAIN.indexOf(to);
      if (at < 0) return;
      knowCourier(order, courier);
      if (at >= target) return;
      for (const step of COURIER_CHAIN.slice(at + 1, target + 1)) {
        await transition(tx, deps.now, order, step, { kind: "system" });
      }
      if (to === "DELIVERED") {
        await emit(tx, deps.now, orderBookingEvents["order.delivered"], {
          data: { orderId: order.id, ref: order.ref },
          actor: { kind: "system" },
          correlationId: event.correlationId,
          key: `${order.id}:delivered`,
        });
        await complete(tx, deps, order, event.correlationId);
      }
    },
    { eventId: event.id },
  ).catch(ignoreMissing);
  await settle(deps, orderId, event.correlationId);
}

/** The private lane of each sender whose events travel only there (D-058, private-lanes.json). */
const LANES: Readonly<Record<string, string>> = {
  "auth-security-service": "-from-auth-security",
  "wallet-payments-service": "-from-wallet",
};

/**
 * D-058: an event only auth-security or the wallet may publish (a PIN approval, a payment) is taken
 * only from that sender's private lane, which only it can send to; a lane carries nothing else.
 * Anything else, and a type this service does not consume, belongs on the ordinary inbox.
 */
/**
 * An event the contracts send this service that it does not act on yet (`hold.captured`,
 * `settings.changed`, …): acknowledged and dropped, so it never fills the dead-letter queue and
 * hides a real failure there. It changes nothing here, so where it came from does not matter.
 */
export function notActedOn(body: unknown): string | undefined {
  const type = (body as { type?: unknown } | null)?.type;
  if (typeof type !== "string" || Object.hasOwn(CONSUMED, type) || !Object.hasOwn(EVENTS, type)) {
    return undefined;
  }
  const def = EVENTS[type as keyof typeof EVENTS];
  return (def.consumers as readonly string[]).includes("order-booking-service") ? type : undefined;
}

export function onItsQueue(queue: string, body: unknown): boolean {
  const type = (body as { type?: unknown } | null)?.type;
  const def =
    typeof type === "string" && Object.hasOwn(CONSUMED, type) ? CONSUMED[type as Type] : undefined;
  const only = def?.producers.length === 1 ? def.producers[0] : undefined;
  const lane = only === undefined ? undefined : LANES[only];
  return lane === Object.values(LANES).find((suffix) => queue.endsWith(suffix));
}

/**
 * A queue message: VALIDATION_FAILED for one that breaks its contract (dead-letter it); a duplicate
 * is skipped; an error is thrown so the queue retries.
 */
export async function handleEvent(deps: Deps, body: unknown): Promise<"processed" | "duplicate"> {
  const type = (body as { type?: unknown } | null)?.type;
  if (typeof type !== "string" || !Object.hasOwn(CONSUMED, type)) throw refuse("VALIDATION_FAILED");
  const def = CONSUMED[type as Type] as EventDef;
  const parsed = parseEvent(def, body);
  if (!parsed.ok) throw refuse("VALIDATION_FAILED");
  const event = parsed.event as Envelope;
  if (await deps.store.tx(SYSTEM, (tx) => tx.isRecorded(event.id))) return "duplicate";
  try {
    await (HANDLERS[type as Type] as Handler<Type>)(deps, event.data as never, event);
  } catch (error) {
    // Recorded with the change by an earlier delivery (`withOrder`'s `eventId`).
    if (error instanceof Replay) return "duplicate";
    throw error;
  }
  // A handler that changed nothing recorded nothing: recorded now (a second time is a no-op).
  await deps.store.tx(SYSTEM, (tx) => tx.recordEvent(event.id), "write");
  return "processed";
}
