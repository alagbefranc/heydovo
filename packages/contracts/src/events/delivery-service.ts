import { z } from "zod";

import { Cents, HttpsUrl, IsoUtc, text, Uuid } from "../common/primitives";
import { DeliveryProvider } from "../rpc/delivery-service";
import { defineEvents } from "./define";

/** Courier deliveries (services/delivery-service/CLAUDE.md, docs/ALGORITHMS.md §11, §19). */

const producers = ["delivery-service"] as const;
const consumers = ["order-booking-service", "agent-orchestrator"] as const;

const delivery = z.object({
  deliveryId: Uuid,
  orderId: Uuid,
  provider: DeliveryProvider,
  etaAt: IsoUtc.optional(),
  trackingUrl: HttpsUrl.optional(),
});

const reasonCode = z.string().regex(/^[a-z0-9_]{1,60}$/);

export const deliveryServiceEvents = defineEvents({
  "delivery.quoted": {
    producers,
    consumers,
    data: z.object({
      quoteId: Uuid,
      provider: DeliveryProvider,
      feeCents: Cents,
      etaAt: IsoUtc,
      expiresAt: IsoUtc,
    }),
    shape: "designed",
    note: "A quote comes before any delivery or order exists, so it carries the quote, not the documented deliveryId and orderId.",
  },
  "delivery.created": {
    producers,
    consumers,
    data: delivery.extend({ quoteId: Uuid, feeCents: Cents }),
    shape: "mixed",
  },
  "delivery.assigned": {
    producers,
    consumers,
    /** The courier's first name only: never their phone. */
    data: delivery.extend({ courierFirstName: text(40).optional() }),
    shape: "mixed",
  },
  "delivery.picked_up": { producers, consumers, data: delivery, shape: "mixed" },
  "delivery.delivered": { producers, consumers, data: delivery, shape: "mixed" },
  "delivery.cancelled": {
    producers,
    consumers,
    data: delivery.extend({ reasonCode: reasonCode.optional() }),
    shape: "mixed",
  },
  "delivery.failed": {
    producers,
    consumers,
    data: delivery.extend({ reasonCode }),
    shape: "mixed",
  },
});
