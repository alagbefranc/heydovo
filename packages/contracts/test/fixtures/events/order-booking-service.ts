import type { orderBookingEvents } from "../../../src/events/order-booking-service";
import { sample } from "../sample";
import type { EventFixtures } from "../types";

const order = { orderId: sample.orderId, ref: sample.orderRef } as const;
const booking = { bookingId: sample.bookingId, ref: sample.bookingRef } as const;
const badOrder = [
  { orderId: sample.orderId },
  { ...order, ref: "4821" },
  { ...order, orderId: "o1" },
];
/** A delivery at completion: of the courier's $8.10 the customer paid $6.50, the platform $1.60. */
const finalAmounts = {
  itemsSubtotalCents: 2547,
  commissionCents: 127,
  serviceFeeCents: 250,
  deliveryFeeShownCents: 650,
  deliveryExtraPaidCents: 0,
  courierFeeCents: 810,
} as const;
const badBooking = [{ bookingId: sample.bookingId }, { ...booking, ref: "booking-1" }];

export const orderBookingEventFixtures: EventFixtures<typeof orderBookingEvents> = {
  "order.draft_created": {
    valid: [
      {
        ...order,
        userId: sample.userId,
        vendorId: sample.vendorId,
        fulfilment: "delivery",
        totals: sample.totals,
      },
    ],
    invalid: [
      {
        ...order,
        userId: sample.userId,
        vendorId: sample.vendorId,
        fulfilment: "delivery",
        totals: { ...sample.totals, totalCents: 1 },
      },
      {
        ...order,
        userId: sample.userId,
        vendorId: sample.vendorId,
        fulfilment: "drone",
        totals: sample.totals,
      },
    ],
  },
  "order.awaiting_payment": {
    valid: [
      { ...order, method: "wallet" },
      {
        ...order,
        method: "split",
        linkUrl: "https://heydovo.com/l/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      },
    ],
    invalid: [
      { ...order, method: "cash" },
      { ...order, method: "link", linkUrl: "heydovo.com/l/x" },
      { method: "wallet" },
    ],
  },
  "order.confirmed": {
    valid: [
      {
        ...order,
        userId: sample.userId,
        vendorId: sample.vendorId,
        locationId: sample.locationId,
        fulfilment: "pickup",
        totals: { ...sample.totals, deliveryFeeCents: 0, totalCents: 2914 },
        acceptDeadline: sample.later,
      },
    ],
    invalid: [
      {
        ...order,
        userId: sample.userId,
        vendorId: sample.vendorId,
        locationId: sample.locationId,
        fulfilment: "pickup",
        totals: sample.totals,
      },
      {
        ...order,
        userId: sample.userId,
        vendorId: sample.vendorId,
        fulfilment: "pickup",
        totals: sample.totals,
        acceptDeadline: sample.later,
      },
    ],
  },
  "order.accepted": {
    valid: [{ ...order, vendorId: sample.vendorId }],
    invalid: [order, { ...order, vendorId: "mamas-market" }],
  },
  "order.declined": {
    valid: [
      { ...order, vendorId: sample.vendorId },
      { ...order, vendorId: sample.vendorId, reason: "out_of_stock" },
    ],
    invalid: [{ ...order, vendorId: sample.vendorId, reason: "did not feel like it" }, order],
  },
  "order.substitution_proposed": {
    valid: [
      {
        ...order,
        items: [
          {
            productId: sample.productId,
            name: "Palm Oil 1 L",
            substitute: { ...sample.line, name: "Zomi Palm Oil 1 L", qty: 1, unitPriceCents: 799 },
          },
        ],
      },
      {
        ...order,
        items: [{ productId: sample.productId, name: "Palm Oil 1 L", substitute: null }],
      },
    ],
    invalid: [
      { ...order, items: [] },
      { ...order, items: [{ productId: sample.productId, name: "Palm Oil 1 L" }] },
    ],
  },
  "order.item_refunded": {
    valid: [
      {
        ...order,
        items: [{ productId: sample.productId, name: "Palm Oil 1 L", refundCents: 749 }],
      },
    ],
    invalid: [
      { ...order, items: [{ productId: sample.productId, name: "Palm Oil 1 L", refundCents: 0 }] },
      order,
    ],
  },
  "order.ready": {
    valid: [
      { ...order, readyAt: sample.time, fulfilment: "delivery" },
      {
        orderId: sample.orderId,
        ref: sample.pickupRef,
        readyAt: sample.time,
        fulfilment: "pickup",
        pickupCode: sample.pickupCode,
      },
    ],
    invalid: [
      { ...order, fulfilment: "delivery" },
      { ...order, readyAt: sample.time, fulfilment: "pickup", pickupCode: "k7p2qx" },
      { ...order, readyAt: sample.time, fulfilment: "pickup", pickupCode: "123456" },
    ],
  },
  "order.collected": { valid: [order], invalid: badOrder },
  "order.delivered": { valid: [order], invalid: badOrder },
  "order.completed": {
    // The first is today's event; the others carry the final amounts, and the times for the
    // on-time figure (the owner, 2026-12-23).
    valid: [
      order,
      { ...order, finalAmounts },
      { ...order, finalAmounts, readyAt: sample.later, promisedReadyAt: sample.time },
      {
        orderId: sample.orderId,
        ref: sample.pickupRef,
        finalAmounts: {
          itemsSubtotalCents: 2547,
          commissionCents: 127,
          serviceFeeCents: 250,
          deliveryFeeShownCents: 0,
          deliveryExtraPaidCents: 0,
        },
      },
    ],
    invalid: [
      ...badOrder,
      { ...order, finalAmounts: {} },
      { ...order, promisedReadyAt: "in 20 min" },
      { ...order, finalAmounts: { ...finalAmounts, commissionCents: 1.27 } },
      { ...order, finalAmounts: { ...finalAmounts, courierFeeCents: -1 } },
    ],
  },
  "order.cancelled": {
    valid: [
      { ...order, by: "user", reason: "Changed my mind", refundCents: 3564 },
      { ...order, by: "system", reason: "Not accepted in time", refundCents: 3564 },
    ],
    invalid: [
      { ...order, by: "courier", reason: "x", refundCents: 0 },
      { ...order, by: "user", reason: "x", refundCents: -1 },
      { ...order, by: "user", refundCents: 0 },
    ],
  },
  "booking.confirmed": {
    valid: [
      {
        ...booking,
        userId: sample.userId,
        vendorId: sample.vendorId,
        slotStart: sample.time,
        slotEnd: sample.later,
        emergency: true,
      },
    ],
    invalid: [
      {
        ...booking,
        userId: sample.userId,
        vendorId: sample.vendorId,
        slotStart: "tonight",
        slotEnd: sample.later,
        emergency: true,
      },
      {
        ...booking,
        userId: sample.userId,
        vendorId: sample.vendorId,
        slotStart: sample.time,
        slotEnd: sample.later,
      },
    ],
  },
  "booking.on_the_way": {
    valid: [booking, { ...booking, etaAt: sample.later }],
    invalid: [{ ...booking, etaAt: "8:15 pm" }, { ref: sample.bookingRef }],
  },
  "booking.started": { valid: [booking], invalid: badBooking },
  "booking.final_quote_sent": {
    valid: [{ ...booking, finalAmountCents: 18500 }],
    invalid: [booking, { ...booking, finalAmountCents: 0 }],
  },
  "booking.final_quote_answered": {
    valid: [
      { ...booking, answer: "approve", revision: 1, extraCents: 22700 },
      { ...booking, answer: "decline", revision: 2, extraCents: 0 },
    ],
    invalid: [
      { ...booking, answer: "maybe", revision: 1, extraCents: 0 },
      { ...booking, answer: "approve", revision: 3, extraCents: 0 },
      { ...booking, answer: "approve", revision: 1 },
    ],
  },
  "booking.completed": { valid: [booking], invalid: badBooking },
  "booking.cancelled": {
    valid: [
      { ...booking, by: "user", reason: "Fixed it myself", refundCents: 9500, late: false },
      { ...booking, by: "user", reason: "Too late", refundCents: 0, late: true },
    ],
    invalid: [
      { ...booking, by: "user", reason: "x", refundCents: 9500 },
      { ...booking, by: "nobody", reason: "x", refundCents: 0, late: false },
    ],
  },
  "booking.no_show": {
    valid: [
      { ...booking, by: "vendor" },
      { ...booking, by: "user" },
      { ...booking, by: "user", arrivedAt: sample.time, graceEndsAt: sample.later },
    ],
    invalid: [booking, { ...booking, by: "staff" }, { ...booking, by: "user", arrivedAt: "soon" }],
  },
  "delivery.no_courier": {
    valid: [
      {
        orderId: sample.orderId,
        ref: sample.orderRef,
        userId: sample.userId,
        pickupRefundCents: 734,
        cancelRefundCents: 3447,
        replyBy: sample.later,
      },
    ],
    invalid: [
      { orderId: sample.orderId, ref: sample.orderRef, userId: sample.userId },
      {
        orderId: sample.orderId,
        ref: sample.orderRef,
        userId: sample.userId,
        pickupRefundCents: -1,
        cancelRefundCents: 3447,
        replyBy: sample.later,
      },
      {
        orderId: sample.orderId,
        ref: sample.orderRef,
        userId: sample.userId,
        pickupRefundCents: 734,
        cancelRefundCents: 3447,
        replyBy: "in 2 hours",
      },
    ],
  },
  "delivery.over_cap": {
    valid: [
      {
        orderId: sample.orderId,
        ref: sample.orderRef,
        userId: sample.userId,
        feeShownCents: 650,
        quoteCents: 1290,
        extraCents: 140,
        extraSummaryHash: sample.summaryHash,
        replyBy: sample.later,
      },
    ],
    invalid: [
      { orderId: sample.orderId, feeShownCents: 650, bookedQuoteCents: 1290 },
      {
        orderId: sample.orderId,
        ref: sample.orderRef,
        userId: sample.userId,
        feeShownCents: 650,
        quoteCents: 1290,
        extraCents: 0,
        extraSummaryHash: sample.summaryHash,
        replyBy: sample.later,
      },
      {
        orderId: sample.orderId,
        ref: sample.orderRef,
        userId: sample.userId,
        feeShownCents: 650,
        quoteCents: 1290,
        extraCents: 140,
        replyBy: sample.later,
      },
    ],
  },
  "delivery.absorbed_over_cap": {
    valid: [
      {
        orderId: sample.orderId,
        ref: sample.orderRef,
        absorbedCents: 640,
        capCents: 500,
        cause: "no_reply",
      },
      {
        orderId: sample.orderId,
        ref: sample.orderRef,
        absorbedCents: 580,
        capCents: 500,
        cause: "below_ask_minimum",
      },
    ],
    invalid: [
      {
        orderId: sample.orderId,
        ref: sample.orderRef,
        absorbedCents: 640,
        capCents: 500,
        cause: "staff_decided",
      },
      {
        orderId: sample.orderId,
        ref: sample.orderRef,
        absorbedCents: 0,
        capCents: 500,
        cause: "no_reply",
      },
    ],
  },
  "delivery.over_cap_cancelled": {
    valid: [
      {
        orderId: sample.orderId,
        ref: sample.orderRef,
        riseCents: 1850,
        refundCents: 3564,
        cause: "no_reply",
      },
      {
        orderId: sample.orderId,
        ref: sample.orderRef,
        riseCents: 1600,
        refundCents: 3564,
        cause: "payment_not_completed",
      },
    ],
    invalid: [
      {
        orderId: sample.orderId,
        ref: sample.orderRef,
        riseCents: 0,
        refundCents: 3564,
        cause: "no_reply",
      },
      {
        orderId: sample.orderId,
        ref: sample.orderRef,
        riseCents: 1850,
        refundCents: 3564,
        cause: "below_ask_minimum",
      },
      { orderId: sample.orderId, ref: sample.orderRef, riseCents: 1850, cause: "no_reply" },
    ],
  },
};
