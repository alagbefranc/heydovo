import type { deliveryServiceEvents } from "../../../src/events/delivery-service";
import { id, sample } from "../sample";
import type { EventFixtures } from "../types";

const delivery = {
  deliveryId: id(51),
  orderId: sample.orderId,
  provider: "uber_direct",
  etaAt: sample.later,
  trackingUrl: "https://delivery.uber.com/orders/abc",
} as const;
const quoted = {
  quoteId: id(50),
  provider: "uber_direct",
  feeCents: 650,
  etaAt: sample.later,
  expiresAt: "2026-11-29T15:57:00Z",
} as const;

export const deliveryServiceEventFixtures: EventFixtures<typeof deliveryServiceEvents> = {
  "delivery.quoted": {
    valid: [quoted],
    invalid: [
      { ...quoted, expiresAt: undefined },
      { ...quoted, feeCents: 6.5 },
      { ...quoted, provider: "pigeon" },
    ],
  },
  "delivery.created": {
    valid: [{ ...delivery, quoteId: id(50), feeCents: 720 }],
    invalid: [delivery, { ...delivery, quoteId: id(50), feeCents: -720 }],
  },
  "delivery.assigned": {
    valid: [{ ...delivery, courierFirstName: "Sam" }, delivery],
    invalid: [
      { ...delivery, courierFirstName: "" },
      { ...delivery, deliveryId: undefined },
    ],
  },
  "delivery.picked_up": {
    valid: [delivery, { deliveryId: id(51), orderId: sample.orderId, provider: "uber_direct" }],
    invalid: [
      { ...delivery, orderId: undefined },
      { ...delivery, trackingUrl: "javascript:x" },
    ],
  },
  "delivery.delivered": {
    valid: [delivery],
    invalid: [
      { ...delivery, etaAt: "soon" },
      { ...delivery, provider: undefined },
    ],
  },
  "delivery.cancelled": {
    valid: [delivery, { ...delivery, reasonCode: "order_cancelled" }],
    invalid: [{ ...delivery, reasonCode: "Customer +14165550121 cancelled" }, {}],
  },
  "delivery.failed": {
    valid: [{ ...delivery, reasonCode: "courier_unavailable" }],
    invalid: [delivery, { ...delivery, reasonCode: "" }],
  },
};
