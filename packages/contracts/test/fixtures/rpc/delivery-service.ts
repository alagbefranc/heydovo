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
      valid: [{ orderId: sample.orderId, quoteId: id(50), idempotencyKey: key }],
      invalid: [
        { orderId: sample.orderId, quoteId: id(50) },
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
