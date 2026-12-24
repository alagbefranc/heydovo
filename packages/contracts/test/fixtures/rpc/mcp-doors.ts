import type { orderBookingMcpMethods } from "../../../src/rpc/order-booking-service";
import type { userServiceMcpMethods } from "../../../src/rpc/user-service";
import { id, sample } from "../sample";
import type { RpcFixtures } from "../types";
import { orderBookingRpcFixtures as orders } from "./order-booking-service";

/** Examples of the methods as only Meta Muse's connector calls them (MCP_DOORS). */

const key = sample.idempotencyKey;
/** Whose order it is, and the linked client that asks. */
const who = { userId: sample.userId, clientId: id(41) };
const items = [{ productId: sample.productId, qty: 2 }];
const draftInput = {
  ...who,
  vendorId: sample.vendorId,
  items,
  fulfilment: "delivery",
  addressId: sample.addressId,
  deliveryQuoteId: id(70),
  idempotencyKey: key,
} as const;
const bookingInput = {
  ...who,
  vendorId: sample.vendorId,
  serviceId: id(71),
  slotStart: sample.time,
  slotEnd: sample.later,
  emergency: true,
  addressId: sample.addressId,
  notes: "Kitchen sink leaking",
  idempotencyKey: key,
} as const;
const confirm = {
  ...who,
  draftId: sample.orderId,
  summaryHash: sample.summaryHash,
  idempotencyKey: key,
};
// What the other callers send: no customer, no client. This door refuses it.
const badConfirm = [
  { draftId: sample.orderId, summaryHash: sample.summaryHash, idempotencyKey: key },
  { ...confirm, userId: undefined },
  { ...confirm, clientId: undefined },
  { ...confirm, summaryHash: undefined },
  { ...confirm, idempotencyKey: undefined },
  { ...confirm, pin: "4821" },
];
const cancel = {
  ...who,
  refId: sample.orderId,
  by: "user",
  reason: "Changed my mind",
  confirm: true,
  idempotencyKey: key,
} as const;

export const orderBookingMcpFixtures: RpcFixtures<typeof orderBookingMcpMethods> = {
  createDraft: {
    input: {
      valid: [
        draftInput,
        { ...who, vendorId: sample.vendorId, items, fulfilment: "pickup", idempotencyKey: key },
      ],
      invalid: [
        { ...draftInput, userId: undefined },
        { ...draftInput, clientId: undefined },
        // The plain method's own rules still hold.
        { ...draftInput, deliveryQuoteId: undefined },
        { ...draftInput, items: [{ productId: sample.productId, qty: 1, unitPriceCents: 1 }] },
      ],
    },
    output: orders.createDraft.output,
  },
  updateDraft: {
    input: {
      valid: [{ ...who, draftId: sample.orderId, items, idempotencyKey: key }],
      invalid: [
        { draftId: sample.orderId, items, idempotencyKey: key },
        { userId: sample.userId, draftId: sample.orderId, items, idempotencyKey: key },
        { ...who, draftId: sample.orderId, items },
      ],
    },
    output: orders.updateDraft.output,
  },
  switchFulfilment: {
    input: {
      valid: [{ ...who, draftId: sample.orderId, fulfilment: "pickup", idempotencyKey: key }],
      invalid: [
        { draftId: sample.orderId, fulfilment: "pickup", idempotencyKey: key },
        // Delivery still needs its address and quote.
        { ...who, draftId: sample.orderId, fulfilment: "delivery", idempotencyKey: key },
      ],
    },
    output: orders.switchFulfilment.output,
  },
  requestConfirmation: {
    input: { valid: [confirm], invalid: badConfirm },
    output: orders.requestConfirmation.output,
  },
  createBookingDraft: {
    input: {
      valid: [bookingInput],
      invalid: [
        { ...bookingInput, userId: undefined },
        { ...bookingInput, clientId: undefined },
        // The key of a file in our private bucket is not Muse's to name.
        { ...bookingInput, photoKeys: ["repairs/u1/sink.jpg"] },
      ],
    },
    output: orders.createBookingDraft.output,
  },
  requestBookingConfirmation: {
    input: { valid: [{ ...confirm, draftId: sample.bookingId }], invalid: badConfirm },
    output: orders.requestBookingConfirmation.output,
  },
  getStatus: {
    input: {
      valid: [
        { userId: sample.userId, ref: sample.orderRef },
        { userId: sample.userId, refId: sample.orderId },
      ],
      invalid: [
        { refId: sample.orderId },
        { userId: sample.userId },
        { userId: sample.userId, ref: sample.orderRef, refId: sample.orderId },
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
          timeline: [{ status: "CONFIRMED", at: sample.time }],
        },
      ],
      invalid: orders.getStatus.output.invalid,
    },
  },
  cancel: {
    input: {
      valid: [cancel, { ...cancel, confirm: false }],
      invalid: [
        { ...cancel, userId: undefined },
        { ...cancel, clientId: undefined },
        { ...cancel, by: "staff" },
        { ...cancel, confirm: undefined },
        { ...cancel, refundCents: 99999 },
      ],
    },
    output: orders.cancel.output,
  },
};

const summary = {
  addressId: sample.addressId,
  label: "Home",
  street: sample.address.line1,
  city: sample.address.city,
  isDefault: true,
};
/** The plain method's answer, which this door never gives. */
const saved = {
  addressId: sample.addressId,
  label: "Home",
  address: { ...sample.address, point: sample.point, notes: "Buzzer 12" },
  isDefault: true,
};
const quoteAddress = { ...sample.address, point: sample.point } as const;

export const userServiceMcpFixtures: RpcFixtures<typeof userServiceMcpMethods> = {
  listAddresses: {
    input: {
      valid: [{ userId: sample.userId }, { userId: sample.userId, page: { limit: 10 } }],
      invalid: [{}, { userId: sample.phone }],
    },
    output: {
      valid: [{ items: [summary, { ...summary, label: undefined }] }, { items: [] }],
      invalid: [{ items: [saved] }, {}],
    },
  },
  addAddress: {
    input: {
      valid: [
        {
          userId: sample.userId,
          address: sample.address,
          label: "Home",
          idempotencyKey: key,
        },
      ],
      invalid: [
        // Muse may add an address, never change the default.
        {
          userId: sample.userId,
          address: sample.address,
          makeDefault: true,
          idempotencyKey: key,
        },
        { address: sample.address, idempotencyKey: key },
        { userId: sample.userId, address: sample.address },
      ],
    },
    output: { valid: [summary], invalid: [saved, {}] },
  },
  getDeliveryAddress: {
    input: {
      valid: [{ userId: sample.userId, addressId: sample.addressId }],
      invalid: [{ addressId: sample.addressId }, { userId: sample.userId }],
    },
    output: {
      valid: [quoteAddress],
      invalid: [
        sample.address,
        { ...quoteAddress, notes: "Buzzer 12" },
        { ...quoteAddress, line2: "Unit 4" },
      ],
    },
  },
  updateProfile: {
    input: {
      valid: [{ userId: sample.userId, firstName: "Ama", idempotencyKey: key }],
      invalid: [
        { firstName: "Ama", idempotencyKey: key },
        { userId: sample.userId, idempotencyKey: key },
        { userId: sample.userId, firstName: "Ama", language: "fr", idempotencyKey: key },
      ],
    },
    output: { valid: [{ ok: true }], invalid: [{}, { ok: false }] },
  },
};
