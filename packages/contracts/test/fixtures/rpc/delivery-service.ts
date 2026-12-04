import type { deliveryServiceMethods } from "../../../src/rpc/delivery-service";
import { id, sample } from "../sample";
import type { RpcFixtures } from "../types";

const key = sample.idempotencyKey;
const dropoff = { ...sample.address, line1: "12 Bloor St W", postalCode: "M4W 1A1" } as const;
const quoteInput = {
  pickup: sample.address,
  dropoff,
  orderValueCents: 2547,
  readyAt: sample.later,
} as const;
const quote = {
  quoteId: id(50),
  provider: "uber_direct",
  feeCents: 650,
  etaAt: sample.later,
  expiresAt: "2026-11-29T15:57:00Z",
} as const;
const bookInput = { orderId: sample.orderId, quoteId: id(50), idempotencyKey: key } as const;
const courier = {
  storeName: "Corner Grocer",
  storePhone: "+14165550101",
  customerFirstName: "Ana",
  customerPhone: "+14165550121",
  items: [{ name: "Oat milk 1 L", quantity: 2 }],
};
const item = { name: "Rice", quantity: 1 };
const booked = {
  deliveryId: id(51),
  provider: "uber_direct",
  feeCents: 720,
  status: "created",
  etaAt: sample.later,
  trackingUrl: "https://delivery.uber.com/orders/abc",
} as const;
const delivery = {
  deliveryId: id(51),
  orderId: sample.orderId,
  provider: "uber_direct",
  status: "assigned",
  feeCents: 720,
  etaAt: sample.later,
  courierFirstName: "Sam",
  updatedAt: sample.time,
} as const;

export const deliveryServiceRpcFixtures: RpcFixtures<typeof deliveryServiceMethods> = {
  quote: {
    input: {
      valid: [quoteInput, { ...quoteInput, dropoff: { ...dropoff, point: sample.point } }],
      invalid: [
        { ...quoteInput, readyAt: undefined },
        { ...quoteInput, orderValueCents: 25.47 },
        { ...quoteInput, dropoff: { ...dropoff, country: "US" } },
        { ...quoteInput, feeCents: 650 },
      ],
    },
    output: {
      valid: [
        { best: quote, alternatives: [] },
        { best: quote, alternatives: [{ ...quote, quoteId: id(52), feeCents: 590 }] },
      ],
      invalid: [
        { best: { ...quote, expiresAt: undefined }, alternatives: [] },
        { best: { ...quote, provider: "doordash" }, alternatives: [] },
        { best: quote },
      ],
    },
  },
  book: {
    input: {
      valid: [
        bookInput,
        { ...bookInput, courier },
        { ...bookInput, courier: { ...courier, items: Array.from({ length: 50 }, () => item) } },
        {
          ...bookInput,
          courier: {
            ...courier,
            storeName: "s".repeat(80),
            customerFirstName: "c".repeat(60),
            items: [{ name: "n".repeat(120), quantity: 99 }],
          },
        },
      ],
      invalid: [
        { orderId: sample.orderId, quoteId: id(50) },
        { ...bookInput, courier: { ...courier, storePhone: "416-555-0101" } },
        { ...bookInput, courier: { ...courier, customerPhone: "4165550121" } },
        { ...bookInput, courier: { ...courier, customerPhone: undefined } },
        { ...bookInput, courier: { ...courier, storePhone: undefined } },
        { ...bookInput, courier: { ...courier, storeName: "s".repeat(81) } },
        { ...bookInput, courier: { ...courier, customerFirstName: "" } },
        { ...bookInput, courier: { ...courier, customerFirstName: "c".repeat(61) } },
        { ...bookInput, courier: { ...courier, items: [] } },
        { ...bookInput, courier: { ...courier, items: Array.from({ length: 51 }, () => item) } },
        { ...bookInput, courier: { ...courier, items: [{ name: "n".repeat(121), quantity: 1 }] } },
        { ...bookInput, courier: { ...courier, items: [{ name: "Rice", quantity: 0 }] } },
        { ...bookInput, courier: { ...courier, items: [{ name: "Rice", quantity: 100 }] } },
        { ...bookInput, courier: { ...courier, items: [{ name: "Rice", quantity: 1.5 }] } },
        { ...bookInput, courier: { ...courier, items: [{ ...item, unitPriceCents: 499 }] } },
        { ...bookInput, courier: { ...courier, items: [{ ...item, notes: "no ice" }] } },
        { ...bookInput, courier: { ...courier, customerLastName: "Silva" } },
        { ...bookInput, courier: { ...courier, staffPhone: "+14165550199" } },
        { orderId: sample.orderId, idempotencyKey: key },
        { orderId: sample.orderId, quoteId: id(50), feeCents: 650, idempotencyKey: key },
      ],
    },
    output: {
      valid: [booked, { ...booked, etaAt: undefined, trackingUrl: undefined }],
      invalid: [
        { ...booked, feeCents: undefined },
        { ...booked, feeCents: -1 },
        { ...booked, trackingUrl: "http://delivery.uber.com/orders/abc" },
      ],
    },
  },
  cancel: {
    input: {
      valid: [{ deliveryId: id(51), idempotencyKey: key }],
      invalid: [{ deliveryId: id(51) }, { deliveryId: "d-51", idempotencyKey: key }],
    },
    output: { valid: [{ ok: true }], invalid: [{ ok: false }, {}] },
  },
  get: {
    input: { valid: [{ deliveryId: id(51) }], invalid: [{}, { orderId: sample.orderId }] },
    output: {
      valid: [delivery, { ...delivery, status: "created", courierFirstName: undefined }],
      invalid: [
        { ...delivery, status: "lost" },
        { ...delivery, orderId: undefined },
      ],
    },
  },
};
