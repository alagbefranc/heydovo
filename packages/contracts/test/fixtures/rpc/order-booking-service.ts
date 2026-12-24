import type { orderBookingMethods } from "../../../src/rpc/order-booking-service";
import { id, sample } from "../sample";
import type { RpcFixtures } from "../types";

const key = sample.idempotencyKey;
const actor = sample.vendorActor;
const items = [{ productId: sample.productId, qty: 2 }];
const draftInput = {
  userId: sample.userId,
  vendorId: sample.vendorId,
  items,
  fulfilment: "delivery",
  addressId: sample.addressId,
  deliveryQuoteId: id(70),
  idempotencyKey: key,
} as const;
const draft = {
  draftId: sample.orderId,
  ref: sample.orderRef,
  status: "DRAFT" as const,
  vendorId: sample.vendorId,
  vendorName: "Mama's Market",
  fulfilment: "delivery" as const,
  lines: [sample.line],
  totals: sample.totals,
  paymentPlan: { walletCents: 3564, linkCents: 0 },
  summaryHash: sample.summaryHash,
  summaryExpiresAt: sample.later,
};
// The final-price page (D-166): $180 of work plus tax and the fee, against $110.17 approved.
const finalTotals = {
  itemsSubtotalCents: 18000,
  itemsTaxCents: 2340,
  feesTaxCents: 33,
  taxCents: 2373,
  deliveryFeeCents: 0,
  serviceFeeCents: 250,
  totalCents: 20623,
};
const finalQuoteByLink = {
  ref: sample.bookingRef,
  vendorName: "FixRight Plumbing",
  serviceName: "Leak repair",
  work: "Replaced the sink trap and supply line",
  totals: finalTotals,
  approvedCents: 11017,
  extraCents: 9606,
  needsPin: false,
  revision: 1 as const,
  state: "pending" as const,
  summaryHash: sample.summaryHash,
};
const finalQuote = {
  ...finalQuoteByLink,
  savedCard: { brand: "Visa", last4: "4242" },
  needsPin: true,
};
const answer = {
  refId: sample.bookingId,
  userId: sample.userId,
  summaryHash: sample.summaryHash,
  idempotencyKey: key,
};
const bookingDraft = {
  draftId: sample.bookingId,
  ref: sample.bookingRef,
  status: "DRAFT",
  vendorId: sample.vendorId,
  vendorName: "FixRight Plumbing",
  serviceName: "Emergency plumbing call-out",
  slotStart: sample.time,
  slotEnd: sample.later,
  emergency: true,
  calloutFeeCents: 9500,
  totals: {
    itemsSubtotalCents: 9500,
    itemsTaxCents: 0,
    feesTaxCents: 0,
    taxCents: 0,
    deliveryFeeCents: 0,
    serviceFeeCents: 250,
    totalCents: 9750,
  },
  paymentPlan: { walletCents: 9750, linkCents: 0 },
  summaryHash: sample.summaryHash,
  summaryExpiresAt: sample.later,
} as const;
const awaiting = {
  status: "AWAITING_PAYMENT",
  paymentPlan: { walletCents: 1500, linkCents: 2064 },
  pinLinkUrl: "https://heydovo.com/l/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  payLinkUrl: "https://heydovo.com/l/CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC",
  expiresAt: sample.later,
} as const;
const confirm = { draftId: sample.orderId, summaryHash: sample.summaryHash, idempotencyKey: key };
const badConfirm = [
  { draftId: sample.orderId, idempotencyKey: key },
  { ...confirm, summaryHash: "yes" },
  { draftId: sample.orderId, summaryHash: sample.summaryHash },
  { ...confirm, userId: sample.userId },
  { ...confirm, totalCents: 1 },
];
const done = { ref: sample.orderRef, status: "ACCEPTED" } as const;
const badDone = [{ ref: sample.orderRef }, { ref: sample.orderRef, status: "SHIPPED" }];
const act = { ref: sample.orderRef, actor, idempotencyKey: key } as const;
// What every vendor action must refuse: no actor, a door that does not exist, no idempotency key.
const badAct = [
  { ref: sample.orderRef, idempotencyKey: key },
  { ...act, actor: { ...actor, via: "voice" } },
  { ...act, actor: { kind: "vendor", staffId: sample.staffId, via: "sms" } },
  { ref: sample.orderRef, actor },
];

export const orderBookingRpcFixtures: RpcFixtures<typeof orderBookingMethods> = {
  createDraft: {
    input: {
      valid: [
        draftInput,
        {
          userId: sample.userId,
          vendorId: sample.vendorId,
          locationId: sample.locationId,
          items,
          fulfilment: "pickup",
          idempotencyKey: key,
        },
      ],
      invalid: [
        { ...draftInput, deliveryQuoteId: undefined },
        { ...draftInput, addressId: undefined },
        { ...draftInput, items: [] },
        { ...draftInput, items: [{ productId: sample.productId, qty: 0 }] },
        { ...draftInput, items: [{ productId: sample.productId, qty: 1, unitPriceCents: 1 }] },
        { ...draftInput, idempotencyKey: undefined },
      ],
    },
    output: {
      valid: [draft],
      invalid: [
        { ...draft, totals: { ...sample.totals, totalCents: 100 } },
        { ...draft, summaryHash: undefined },
        { ...draft, lines: [] },
      ],
    },
  },
  updateDraft: {
    input: {
      valid: [
        { draftId: sample.orderId, items, idempotencyKey: key },
        {
          draftId: sample.orderId,
          addressId: sample.addressId,
          deliveryQuoteId: id(70),
          idempotencyKey: key,
        },
      ],
      invalid: [
        { items, idempotencyKey: key },
        { draftId: sample.orderId, items },
        { draftId: sample.orderId, vendorId: sample.vendorId, idempotencyKey: key },
      ],
    },
    output: { valid: [draft], invalid: [{ ...draft, status: "OPEN" }, {}] },
  },
  requestConfirmation: {
    input: { valid: [confirm], invalid: badConfirm },
    output: {
      valid: [
        awaiting,
        { ...awaiting, payLinkUrl: undefined, paymentPlan: { walletCents: 3564, linkCents: 0 } },
      ],
      invalid: [
        { ...awaiting, status: "CONFIRMED" },
        { ...awaiting, pinLinkUrl: "http://heydovo.com/l/x" },
        { status: "AWAITING_PAYMENT" },
      ],
    },
  },
  markSummaryShown: {
    input: { valid: [confirm], invalid: badConfirm },
    output: {
      valid: [
        {
          draftId: sample.orderId,
          summaryHash: sample.summaryHash,
          summaryExpiresAt: sample.later,
        },
      ],
      invalid: [
        { draftId: sample.orderId, summaryHash: sample.summaryHash },
        { draftId: sample.orderId, summaryHash: "yes", summaryExpiresAt: sample.later },
      ],
    },
  },
  createBookingDraft: {
    input: {
      valid: [
        {
          userId: sample.userId,
          vendorId: sample.vendorId,
          serviceId: id(71),
          slotStart: sample.time,
          slotEnd: sample.later,
          emergency: true,
          addressId: sample.addressId,
          notes: "Kitchen sink leaking",
          photoKeys: ["repairs/u1/sink.jpg"],
          idempotencyKey: key,
        },
      ],
      invalid: [
        {
          userId: sample.userId,
          vendorId: sample.vendorId,
          serviceId: id(71),
          slotStart: sample.time,
          slotEnd: sample.later,
          emergency: true,
          idempotencyKey: key,
        },
        {
          userId: sample.userId,
          vendorId: sample.vendorId,
          serviceId: id(71),
          slotStart: "tonight",
          slotEnd: sample.later,
          emergency: true,
          addressId: sample.addressId,
          idempotencyKey: key,
        },
        {
          userId: sample.userId,
          vendorId: sample.vendorId,
          serviceId: id(71),
          slotStart: sample.time,
          slotEnd: sample.later,
          emergency: true,
          addressId: sample.addressId,
        },
      ],
    },
    output: {
      valid: [bookingDraft],
      invalid: [
        { ...bookingDraft, calloutFeeCents: -1 },
        { ...bookingDraft, ref: undefined },
      ],
    },
  },
  requestBookingConfirmation: {
    input: { valid: [{ ...confirm, draftId: sample.bookingId }], invalid: badConfirm },
    output: { valid: [awaiting], invalid: [{ ...awaiting, expiresAt: undefined }, {}] },
  },
  getStatus: {
    input: {
      valid: [
        { refId: sample.orderId },
        { refId: sample.orderId, userId: sample.userId },
        { ref: sample.orderRef, userId: sample.userId },
      ],
      invalid: [
        {},
        { refId: sample.orderRef },
        { ref: sample.orderRef },
        { refId: sample.orderId, ref: sample.orderRef, userId: sample.userId },
        { refId: sample.orderId, pickupCode: sample.pickupCode },
      ],
    },
    output: {
      valid: [
        {
          refType: "order",
          refId: sample.orderId,
          ref: sample.orderRef,
          status: "COURIER_ASSIGNED",
          vendorName: "Mama's Market",
          fulfilment: "delivery",
          lines: [sample.line],
          totals: sample.totals,
          etaAt: sample.later,
          courierTrackingUrl: "https://direct-order.uber.com/orders/abc",
          timeline: [{ status: "CONFIRMED", at: sample.time }],
        },
        {
          refType: "booking",
          refId: sample.bookingId,
          ref: sample.bookingRef,
          status: "ON_THE_WAY",
          vendorName: "FixRight Plumbing",
          timeline: [],
        },
        {
          refType: "booking",
          refId: sample.bookingId,
          ref: sample.bookingRef,
          status: "STARTED",
          vendorName: "FixRight Plumbing",
          etaAt: sample.later,
          booking: {
            serviceName: "Leak repair",
            slotStart: sample.time,
            slotEnd: sample.later,
            emergency: false,
            calloutFeeCents: 9500,
            setOffAt: sample.time,
            finalQuote: {
              totals: finalTotals,
              approvedCents: 11017,
              state: "declined",
              revision: 1,
            },
          },
          timeline: [{ status: "STARTED", at: sample.time }],
        },
      ],
      invalid: [
        {
          refType: "booking",
          refId: sample.bookingId,
          ref: sample.bookingRef,
          status: "STARTED",
          vendorName: "FixRight Plumbing",
          booking: {
            serviceName: "Leak repair",
            slotStart: sample.time,
            slotEnd: sample.later,
            emergency: false,
            calloutFeeCents: 9500,
            finalQuote: { totals: finalTotals, approvedCents: 11017, state: "sent", revision: 1 },
          },
          timeline: [],
        },
        {
          refType: "order",
          refId: sample.orderId,
          ref: sample.orderRef,
          status: "LOST",
          vendorName: "x",
          timeline: [],
        },
        {
          refType: "order",
          refId: sample.orderId,
          ref: sample.orderRef,
          status: "READY",
          vendorName: "x",
        },
      ],
    },
  },
  cancel: {
    input: {
      valid: [
        {
          refId: sample.orderId,
          by: "user",
          reason: "Changed my mind",
          confirm: false,
          idempotencyKey: key,
        },
        {
          refId: sample.orderId,
          by: "user",
          reason: "Changed my mind",
          confirm: true,
          idempotencyKey: key,
        },
        // Staff, when no courier can be had (D-241).
        {
          refId: sample.orderId,
          by: "staff",
          reason: "No courier tonight",
          cause: "no_courier",
          confirm: false,
          idempotencyKey: key,
        },
      ],
      invalid: [
        {
          refId: sample.orderId,
          by: "user",
          reason: "x",
          cause: "no_courier",
          confirm: true,
          idempotencyKey: key,
        },
        { refId: sample.orderId, by: "user", reason: "x", idempotencyKey: key },
        { refId: sample.orderId, by: "courier", reason: "x", confirm: true, idempotencyKey: key },
        { refId: sample.orderId, by: "user", reason: "x", confirm: true },
        {
          refId: sample.orderId,
          by: "user",
          reason: "x",
          confirm: true,
          refundCents: 99999,
          idempotencyKey: key,
        },
      ],
    },
    output: {
      valid: [
        { cancelled: false, refundCents: 2914, keptCents: 650 },
        { cancelled: true, refundCents: 3564, keptCents: 0 },
        // A booking's late cancel: the late-cancel page, not a cancel (D-166 item 17).
        {
          cancelled: false,
          refundCents: 0,
          keptCents: 11017,
          cancelUrl: "https://heydovo.com/l/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        },
      ],
      invalid: [
        { cancelled: true },
        { cancelled: true, refundCents: -1, keptCents: 0 },
        { cancelled: false, refundCents: 0, keptCents: 11017, cancelUrl: "http://heydovo.com/l/A" },
      ],
    },
  },
  switchFulfilment: {
    input: {
      valid: [
        { draftId: sample.orderId, fulfilment: "pickup", idempotencyKey: key },
        {
          draftId: sample.orderId,
          fulfilment: "delivery",
          addressId: sample.addressId,
          deliveryQuoteId: id(70),
          idempotencyKey: key,
        },
      ],
      invalid: [
        { draftId: sample.orderId, fulfilment: "delivery", idempotencyKey: key },
        { draftId: sample.orderId, fulfilment: "pickup" },
        { draftId: sample.orderId, fulfilment: "teleport", idempotencyKey: key },
      ],
    },
    output: {
      valid: [{ ...draft, fulfilment: "pickup", ref: sample.pickupRef }],
      invalid: [{ ...draft, fulfilment: "both" }, {}],
    },
  },
  accept: {
    input: {
      valid: [act, { actor, idempotencyKey: key }, { ...act, actor: { ...actor, via: "portal" } }],
      invalid: [
        { ...act, ref: "4821" },
        ...badAct.slice(1),
        { ref: sample.orderRef, idempotencyKey: key },
      ],
    },
    output: { valid: [done], invalid: badDone },
  },
  decline: {
    input: {
      valid: [
        { ...act, reason: "out_of_stock" },
        { reason: "other", reasonText: "Power cut", actor, idempotencyKey: key },
      ],
      invalid: [
        act,
        { ...act, reason: "no" },
        { ...act, reason: "too_busy", actor: undefined },
        { ref: sample.orderRef, reason: "too_busy", actor },
      ],
    },
    output: { valid: [{ ref: sample.orderRef, status: "DECLINED" }], invalid: badDone },
  },
  proposeSubstitution: {
    input: {
      valid: [
        { ...act, productId: sample.productId, substituteProductId: id(72) },
        { ...act, productId: sample.productId, substituteProductId: null },
      ],
      invalid: [
        { ...act, productId: sample.productId },
        { ...act, substituteProductId: id(72) },
        { ...act, productId: sample.productId, substituteProductId: id(72), unitPriceCents: 1 },
        ...badAct.slice(0, 1),
      ],
    },
    output: { valid: [{ ref: sample.orderRef, status: "PREPARING" }], invalid: badDone },
  },
  markReady: {
    input: { valid: [act, { ...act, actor: { ...actor, via: "whatsapp" } }], invalid: badAct },
    output: {
      valid: [
        { ref: sample.orderRef, status: "READY" },
        { ref: sample.pickupRef, status: "READY_FOR_PICKUP" },
      ],
      invalid: badDone,
    },
  },
  verifyPickupCode: {
    input: {
      valid: [{ ...act, ref: sample.pickupRef, pickupCode: sample.pickupCode }],
      invalid: [
        act,
        { ...act, pickupCode: "k7p2qx" },
        { ...act, pickupCode: "K7P2Q0" },
        { ref: sample.pickupRef, pickupCode: sample.pickupCode, idempotencyKey: key },
      ],
    },
    output: { valid: [{ ref: sample.pickupRef, status: "COLLECTED" }], invalid: badDone },
  },
  updateBookingStatus: {
    input: {
      valid: [
        { ...act, ref: sample.bookingRef, status: "ON_THE_WAY" },
        // Still parses (backward compatible); refused by behaviour (D-166 item 22).
        { ...act, ref: sample.bookingRef, status: "DONE" },
        {
          ...act,
          ref: sample.bookingRef,
          status: "NO_SHOW",
          noShow: { missedBy: "customer", arrivedAt: sample.time },
        },
      ],
      invalid: [
        {
          ...act,
          ref: sample.bookingRef,
          status: "STARTED",
          noShow: { missedBy: "customer", arrivedAt: sample.time },
        },
        {
          ...act,
          ref: sample.bookingRef,
          status: "NO_SHOW",
          noShow: { missedBy: "vendor", arrivedAt: sample.time },
        },
        { ...act, ref: sample.bookingRef },
        { ...act, ref: sample.bookingRef, status: "COMPLETED" },
        { ref: sample.bookingRef, status: "STARTED", idempotencyKey: key },
      ],
    },
    output: { valid: [{ ref: sample.bookingRef, status: "ON_THE_WAY" }], invalid: badDone },
  },
  submitFinalQuote: {
    input: {
      valid: [
        { ...act, ref: sample.bookingRef, finalAmountCents: 18500, notes: "Replaced the trap" },
      ],
      invalid: [
        { ...act, ref: sample.bookingRef },
        { ...act, ref: sample.bookingRef, finalAmountCents: 0 },
        { ...act, ref: sample.bookingRef, finalAmountCents: 185.5 },
        { ref: sample.bookingRef, finalAmountCents: 18500, idempotencyKey: key },
      ],
    },
    output: {
      valid: [{ ref: sample.bookingRef, status: "FINAL_QUOTE_PENDING" }],
      invalid: badDone,
    },
  },
  chooseOverCapOption: {
    input: {
      valid: [
        { orderId: sample.orderId, userId: sample.userId, choice: "pickup", idempotencyKey: key },
        { orderId: sample.orderId, userId: sample.userId, choice: "cancel", idempotencyKey: key },
      ],
      invalid: [
        {
          orderId: sample.orderId,
          userId: sample.userId,
          choice: "pay_extra",
          idempotencyKey: key,
        },
        { orderId: sample.orderId, choice: "cancel", idempotencyKey: key },
        { orderId: sample.orderId, userId: sample.userId, choice: "cancel" },
        {
          orderId: sample.orderId,
          userId: sample.userId,
          choice: "cancel",
          approvalIds: [sample.approvalId],
          idempotencyKey: key,
        },
      ],
    },
    output: {
      valid: [
        { ref: sample.pickupRef, status: "READY_FOR_PICKUP", refundCents: 767 },
        { ref: sample.orderRef, status: "CANCELLED", refundCents: 3564 },
      ],
      invalid: [
        { ref: sample.orderRef, status: "CANCELLED" },
        { ref: sample.orderRef, status: "GONE", refundCents: 0 },
      ],
    },
  },
  requestExtraConfirmation: {
    input: {
      valid: [
        {
          orderId: sample.orderId,
          userId: sample.userId,
          summaryHash: sample.summaryHash,
          idempotencyKey: key,
        },
      ],
      invalid: [
        { orderId: sample.orderId, userId: sample.userId, idempotencyKey: key },
        { orderId: sample.orderId, userId: sample.userId, summaryHash: sample.summaryHash },
        {
          orderId: sample.orderId,
          userId: sample.userId,
          summaryHash: sample.summaryHash,
          amountCents: 140,
          idempotencyKey: key,
        },
      ],
    },
    output: { valid: [awaiting], invalid: [{ ...awaiting, status: "CONFIRMED" }, {}] },
  },
  listVendorOrders: {
    input: {
      valid: [
        { actor: sample.portalActor },
        {
          actor: { ...sample.portalActor, role: "staff" },
          status: ["CONFIRMED", "ACCEPTED"],
          period: { from: "2026-11-01", to: "2026-11-29" },
          locationId: sample.locationId,
          page: { limit: 50 },
        },
      ],
      invalid: [
        { vendorId: sample.vendorId },
        { actor: sample.portalActor, page: { limit: 51 } },
        { actor: sample.portalActor, status: ["SHIPPED"] },
        { actor: sample.portalActor, vendorId: sample.vendorId },
      ],
    },
    output: {
      valid: [
        {
          items: [
            {
              orderId: sample.orderId,
              ref: sample.orderRef,
              status: "ACCEPTED",
              fulfilment: "delivery",
              locationId: sample.locationId,
              customerFirstName: "Francis",
              itemsSummary: "Garri 2 kg ×2, Palm Oil 1 L",
              itemsSubtotalCents: 2547,
              createdAt: sample.time,
              lastAction: { status: "ACCEPTED", byName: "Ama", via: "sms", at: sample.time },
            },
          ],
          nextCursor: "c2",
        },
        { items: [] },
      ],
      invalid: [
        { items: [{ orderId: sample.orderId, ref: sample.orderRef, status: "ACCEPTED" }] },
        {},
      ],
    },
  },
  listVendorBookings: {
    input: {
      valid: [
        { actor: sample.portalActor },
        { actor: sample.portalActor, status: ["BOOKED"], page: { limit: 10, cursor: "c1" } },
      ],
      invalid: [
        {},
        { actor: sample.portalActor, page: { limit: 0 } },
        { actor: sample.portalActor, status: ["READY"] },
      ],
    },
    output: {
      valid: [
        {
          items: [
            {
              bookingId: sample.bookingId,
              ref: sample.bookingRef,
              status: "BOOKED",
              serviceName: "Emergency plumbing",
              slotStart: sample.time,
              slotEnd: sample.later,
              emergency: true,
              calloutFeeCents: 9500,
            },
          ],
        },
      ],
      invalid: [
        {
          items: [
            {
              bookingId: sample.bookingId,
              ref: sample.bookingRef,
              status: "BOOKED",
              serviceName: "x",
              slotStart: sample.time,
              slotEnd: sample.later,
              emergency: true,
              calloutFeeCents: -1,
            },
          ],
        },
        {},
      ],
    },
  },
  getTrackLink: {
    input: {
      valid: [{ refId: sample.orderId, userId: sample.userId, idempotencyKey: key }],
      invalid: [
        { refId: sample.orderId, userId: sample.userId },
        { refId: sample.orderRef, userId: sample.userId, idempotencyKey: key },
        { refId: sample.orderId, idempotencyKey: key },
      ],
    },
    output: {
      valid: [
        {
          url: "https://heydovo.com/l/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
          expiresAt: sample.later,
        },
      ],
      invalid: [
        { url: "http://heydovo.com/l/AAAA", expiresAt: sample.later },
        { url: "https://heydovo.com/l/AAAA" },
        {},
      ],
    },
  },
  getFinalQuoteLink: {
    input: {
      valid: [{ refId: sample.bookingId, userId: sample.userId, idempotencyKey: key }],
      invalid: [
        { refId: sample.bookingId, userId: sample.userId },
        { refId: sample.bookingRef, userId: sample.userId, idempotencyKey: key },
      ],
    },
    output: {
      valid: [
        {
          url: "https://heydovo.com/l/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
          expiresAt: sample.later,
          purpose: "final_price",
        },
        {
          url: "https://heydovo.com/l/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
          expiresAt: sample.later,
          purpose: "pay_link",
        },
      ],
      invalid: [
        { url: "https://heydovo.com/l/AAAA", expiresAt: sample.later, purpose: "track" },
        { url: "https://heydovo.com/l/AAAA", expiresAt: sample.later },
      ],
    },
  },
  getFinalQuote: {
    input: {
      valid: [{ refId: sample.bookingId, userId: sample.userId }],
      invalid: [{ refId: sample.bookingId }, { refId: sample.bookingRef, userId: sample.userId }],
    },
    output: {
      valid: [
        finalQuote,
        { ...finalQuote, approvedCents: 30000, extraCents: 0, needsPin: false, state: "approved" },
        { ...finalQuoteByLink, needsPin: false, revision: 2, state: "declined" },
      ],
      invalid: [
        { ...finalQuote, extraCents: 100 },
        { ...finalQuote, needsPin: false },
        { ...finalQuote, revision: 3 },
      ],
    },
  },
  answerFinalQuote: {
    input: {
      valid: [
        { ...answer, answer: "approve" },
        { ...answer, answer: "decline" },
      ],
      invalid: [
        { ...answer, answer: "maybe" },
        { refId: sample.bookingId, userId: sample.userId, answer: "approve", idempotencyKey: key },
        {
          refId: sample.bookingId,
          userId: sample.userId,
          summaryHash: sample.summaryHash,
          answer: "approve",
        },
      ],
    },
    output: {
      valid: [
        { ref: sample.bookingRef, status: "COMPLETED", next: "none" },
        { ref: sample.bookingRef, status: "FINAL_APPROVED", next: "pay_link_texted" },
        { ref: sample.bookingRef, status: "STARTED", next: "none" },
      ],
      invalid: [
        { ref: sample.bookingRef, status: "COMPLETED" },
        { ref: sample.bookingRef, status: "COMPLETED", next: "pin" },
      ],
    },
  },
};
