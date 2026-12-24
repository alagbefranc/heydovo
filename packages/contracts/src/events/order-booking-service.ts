import { z } from "zod";

import { Fulfilment, OrderLine, Totals } from "../common/domain";
import {
  Cents,
  HttpsUrl,
  IsoUtc,
  OrderRef,
  PickupCode,
  PositiveCents,
  SummaryHash,
  text,
  Uuid,
} from "../common/primitives";
import { CancelledBy, DeclineReason } from "../rpc/order-booking-service";
import { defineEvents } from "./define";

/**
 * Who acted, and through which door, is on the envelope's `actor` (kind, id, via), so the
 * dashboard can say "accepted by Ama, by text" from the event alone. auth-security consumes every
 * one of these to void the vendor actions that are still open for that step (docs/ALGORITHMS.md §17).
 */
const producers = ["order-booking-service"] as const;
const voider = "auth-security-service";

const order = z.object({ orderId: Uuid, ref: OrderRef });
const booking = z.object({ bookingId: Uuid, ref: OrderRef });
const afterOrder = [
  "agent-orchestrator",
  "reviews-disputes-service",
  "analytics-service",
  voider,
] as const;
const bookingConsumers = [
  "agent-orchestrator",
  "notification-service",
  "reviews-disputes-service",
  voider,
] as const;
/**
 * vendor-service keeps a paid slot booked and frees it when the booking ends (D-166 items 14, 22):
 * without it a paid slot became sellable again once its hold expired. Merged with vendor-service's
 * consumer; order-booking's `TO_VENDOR_SERVICE` must be deployed first (D-169 item 10).
 */
const slotConsumers = [...bookingConsumers, "vendor-service"] as const;

/**
 * An order's amounts as they stand when it completes, after replacements, removed items and a
 * switch to pickup (the owner, 2026-12-23): for analytics-service, which otherwise knows only the
 * amounts of the confirmation. Information only: the wallet never moves money because of an event.
 * All of them, or none. No rule ties one amount to another here: a refused event would stop the
 * order from completing.
 */
export const OrderFinalAmounts = z
  .object({
    /** Before tax. */
    itemsSubtotalCents: Cents,
    /** The platform's commission on that subtotal. */
    commissionCents: Cents,
    serviceFeeCents: Cents,
    /** The delivery fee of the summary, which the customer paid; 0 for a pickup. */
    deliveryFeeShownCents: Cents,
    /** What the customer agreed to pay on top when the courier cost more than the cap (D-022). */
    deliveryExtraPaidCents: Cents,
    /**
     * The courier's whole fee as it was booked; absent for a pickup. The net delivery subsidy is
     * this less the two delivery amounts above (below 0 when the courier cost less).
     */
    courierFeeCents: Cents.optional(),
  })
  .meta({ id: "OrderFinalAmounts" });

/**
 * Minutes after a slot starts before the pro may mark the customer a no-show, and only from
 * ON_THE_WAY (D-166 item 7). A constant: no setting holds it.
 */
export const NO_SHOW_GRACE_MINUTES = 15;

export const orderBookingEvents = defineEvents({
  "order.draft_created": {
    producers,
    consumers: ["analytics-service"],
    data: order.extend({ userId: Uuid, vendorId: Uuid, fulfilment: Fulfilment, totals: Totals }),
    shape: "mixed",
  },
  "order.awaiting_payment": {
    producers,
    consumers: ["agent-orchestrator"],
    data: order.extend({
      /** How it will be paid: all from the wallet, all by link, or both. */
      method: z.enum(["wallet", "link", "split"]),
      linkUrl: HttpsUrl.optional(),
    }),
    sensitive: ["linkUrl"],
    shape: "mixed",
  },
  "order.confirmed": {
    producers,
    // reviews-disputes-service keeps who the order is for and which vendor it is from, since
    // order.completed carries neither (eligibility for a review or a dispute; step 15).
    consumers: [
      "notification-service",
      "agent-orchestrator",
      "analytics-service",
      "reviews-disputes-service",
    ],
    data: order.extend({
      userId: Uuid,
      vendorId: Uuid,
      locationId: Uuid,
      fulfilment: Fulfilment,
      totals: Totals,
      acceptDeadline: IsoUtc,
      /**
       * The items line of the vendor's new-order alert, "Garri 2 kg x2, Palm Oil 1 L" (step 17,
       * additive and optional): notification-service shows it in `vendor.new_order`; without it the
       * alert points to the dashboard for the items.
       */
      itemsLine: text(300).optional(),
    }),
    shape: "mixed",
  },
  "order.accepted": {
    producers,
    // notification-service ends the new-order reminder (step 17, additive).
    consumers: ["agent-orchestrator", "analytics-service", "notification-service", voider],
    data: order.extend({ vendorId: Uuid }),
    shape: "mixed",
  },
  "order.declined": {
    producers,
    consumers: ["agent-orchestrator", "analytics-service", "notification-service", voider],
    data: order.extend({ vendorId: Uuid, reason: DeclineReason.optional() }),
    shape: "mixed",
  },
  "order.substitution_proposed": {
    producers,
    consumers: ["agent-orchestrator", voider],
    data: order.extend({
      items: z
        .array(z.object({ productId: Uuid, name: text(120), substitute: OrderLine.nullable() }))
        .min(1)
        .max(50),
    }),
    shape: "mixed",
  },
  "order.item_refunded": {
    producers,
    consumers: ["agent-orchestrator", voider],
    data: order.extend({
      items: z
        .array(z.object({ productId: Uuid, name: text(120), refundCents: PositiveCents }))
        .min(1)
        .max(50),
    }),
    shape: "mixed",
  },
  "order.ready": {
    producers,
    consumers: ["agent-orchestrator", voider],
    /**
     * `pickupCode` is here for pickup orders only, and this is the one time it leaves the service.
     * A consumer sends it in the chat message and never logs or stores it (§16). So this event
     * never goes to analytics-service, which gets its two times on `order.completed`.
     */
    data: order.extend({
      readyAt: IsoUtc,
      fulfilment: Fulfilment,
      pickupCode: PickupCode.optional(),
    }),
    sensitive: ["pickupCode"],
    shape: "documented",
  },
  "order.collected": { producers, consumers: afterOrder, data: order, shape: "documented" },
  "order.delivered": { producers, consumers: afterOrder, data: order, shape: "documented" },
  "order.completed": {
    producers,
    consumers: afterOrder,
    /** All three additive and optional (the owner, 2026-12-23), for analytics-service. */
    data: order.extend({
      finalAmounts: OrderFinalAmounts.optional(),
      /** When the store marked it ready, as `order.ready` said. */
      readyAt: IsoUtc.optional(),
      /**
       * When the store was expected to have it ready. Absent when order-booking-service holds no
       * such time: never one made up for the on-time figure, which then leaves the order out.
       */
      promisedReadyAt: IsoUtc.optional(),
    }),
    shape: "documented",
  },
  "order.cancelled": {
    producers,
    consumers: ["agent-orchestrator", "notification-service", "analytics-service", voider],
    /** `refundCents` is for information only: the wallet never moves money because of an event. */
    data: order.extend({ by: CancelledBy, reason: text(300), refundCents: Cents }),
    shape: "documented",
  },
  // analytics-service counts bookings from three of these events: confirmed, completed, cancelled
  // (the owner, 2026-12-23, additive). None carries a booking's amounts. It drops the free-text
  // `reason` of a cancellation on arrival: never stored, never logged.
  "booking.confirmed": {
    producers,
    consumers: [...slotConsumers, "analytics-service"],
    data: booking.extend({
      userId: Uuid,
      vendorId: Uuid,
      slotStart: IsoUtc,
      slotEnd: IsoUtc,
      emergency: z.boolean(),
    }),
    shape: "mixed",
  },
  "booking.on_the_way": {
    producers,
    consumers: bookingConsumers,
    data: booking.extend({ etaAt: IsoUtc.optional() }),
    shape: "mixed",
  },
  "booking.started": { producers, consumers: bookingConsumers, data: booking, shape: "mixed" },
  "booking.final_quote_sent": {
    producers,
    consumers: bookingConsumers,
    data: booking.extend({ finalAmountCents: PositiveCents }),
    shape: "mixed",
  },
  /**
   * Added after v1 (D-184): the customer answered the final price on its page. agent-orchestrator
   * tells the pro (a decline: one revised price may follow, D-166 item 21) and, for an approved
   * price above what was approved (`extraCents` > 0, a link payer), texts the difference's pay link
   * from `getFinalQuoteLink`. No link or amount the customer has not seen travels here.
   */
  "booking.final_quote_answered": {
    producers,
    consumers: ["agent-orchestrator"],
    data: booking.extend({
      answer: z.enum(["approve", "decline"]),
      revision: z.union([z.literal(1), z.literal(2)]),
      extraCents: Cents,
    }),
    shape: "designed",
  },
  "booking.completed": {
    producers,
    consumers: [...bookingConsumers, "analytics-service"],
    data: booking,
    shape: "mixed",
  },
  "booking.cancelled": {
    producers,
    consumers: [...slotConsumers, "analytics-service"],
    data: booking.extend({
      by: CancelledBy,
      reason: text(300),
      refundCents: Cents,
      late: z.boolean(),
    }),
    shape: "mixed",
  },
  "booking.no_show": {
    producers,
    consumers: slotConsumers,
    data: booking.extend({
      /** Who missed it: `user` when the pro marked the customer a no-show (D-166 item 7). */
      by: z.enum(["vendor", "user"]),
      /** Additive (D-166 item 14): when the pro says they arrived. */
      arrivedAt: IsoUtc.optional(),
      /** Additive (D-166 item 14): the slot's start plus NO_SHOW_GRACE_MINUTES. */
      graceEndsAt: IsoUtc.optional(),
    }),
    shape: "mixed",
  },
  "delivery.over_cap": {
    producers,
    consumers: ["agent-orchestrator"],
    /**
     * Still above the cap after one re-quote (D-022): agent-orchestrator sends the customer the extra
     * summary and the three choices. `extraSummaryHash` is what a YES to paying the extra must match.
     * `extraCents` is only the part above the cap (the platform absorbs up to the cap), and is at
     * least `deliveryAskMinCents`: a smaller part is absorbed without asking (D-037).
     */
    data: z.object({
      orderId: Uuid,
      ref: OrderRef,
      userId: Uuid,
      feeShownCents: Cents,
      quoteCents: PositiveCents,
      extraCents: PositiveCents,
      extraSummaryHash: SummaryHash,
      replyBy: IsoUtc,
    }),
    shape: "designed",
  },
  "delivery.no_courier": {
    producers,
    consumers: ["agent-orchestrator"],
    /**
     * No courier can be had for a ready order (D-241): agent-orchestrator texts the customer the
     * `delivery.no_courier` template and matches the answer, pickup or cancel, in code; it comes back
     * through `chooseOverCapOption`. Not `delivery.over_cap`: no fee went up. Once per order, and
     * never beside an open over-cap offer; a courier booked meanwhile closes it. The two amounts are the card's share (D-159), for the message only: the wallet never moves money because
     * of an event.
     */
    data: z.object({
      orderId: Uuid,
      ref: OrderRef,
      userId: Uuid,
      /** What picking it up gives back: the delivery fee and its tax, and any extra paid. */
      pickupRefundCents: Cents,
      /** What cancelling gives back: everything. */
      cancelRefundCents: Cents,
      /**
       * 2 hours after the offer (the owner, 2026-12-24). Until then we keep looking for a courier;
       * with no answer by then the order is cancelled and refunded in full, and Hey Dovo pays the
       * store.
       */
      replyBy: IsoUtc,
    }),
    shape: "designed",
  },
  "delivery.absorbed_over_cap": {
    producers,
    consumers: ["notification-service", "admin-service", "analytics-service"],
    /**
     * The platform booked anyway and absorbed more than the cap: ops is alerted every time (D-022).
     * `below_ask_minimum`: the part above the cap was under `deliveryAskMinCents`, so the customer was
     * not asked (D-037). `no_reply` and `payment_not_completed` absorb only up to
     * `deliveryAbsorbMaxCents`; above it the order is cancelled (`delivery.over_cap_cancelled`).
     */
    data: z.object({
      orderId: Uuid,
      ref: OrderRef,
      absorbedCents: PositiveCents,
      capCents: Cents,
      cause: z.enum(["no_reply", "payment_not_completed", "below_ask_minimum"]),
    }),
    shape: "designed",
  },
  "delivery.over_cap_cancelled": {
    producers,
    consumers: ["notification-service", "admin-service", "analytics-service"],
    /**
     * The rise was above `deliveryAbsorbMaxCents` and the customer did not choose in time (D-037):
     * the courier is not booked, the customer gets a full refund (wallet `refund`, reason
     * `over_cap_cancel`), the vendor is paid for the items (`compensateVendor`) and ops is alerted
     * (staff may still book by hand). Any open `delivery_extra` hold or payment link is released or
     * voided first, so a late payment cannot land on a cancelled order. `refundCents` is for
     * information only: the wallet never moves money because of an event.
     */
    data: z.object({
      orderId: Uuid,
      ref: OrderRef,
      riseCents: PositiveCents,
      refundCents: Cents,
      cause: z.enum(["no_reply", "payment_not_completed"]),
    }),
    shape: "designed",
    note: "Derived: an extra the customer agreed to but did not pay in time is treated like no reply.",
  },
});
