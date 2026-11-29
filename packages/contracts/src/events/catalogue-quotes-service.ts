import { z } from "zod";

import { IsoUtc, PositiveCents, Uuid } from "../common/primitives";
import { defineEvents } from "./define";

/** Only catalogue-quotes-service publishes these. None carries a quote's description or photos. */
const producers = ["catalogue-quotes-service"] as const;
const quoteConsumers = [
  "agent-orchestrator",
  "order-booking-service",
  "notification-service",
] as const;

const quote = z.object({
  quoteId: Uuid,
  userId: Uuid,
  vendorId: Uuid,
  serviceId: Uuid.optional(),
});

export const catalogueQuotesEvents = defineEvents({
  "stock.changed": {
    producers,
    consumers: ["analytics-service"],
    data: z.object({ productId: Uuid, vendorId: Uuid, inStock: z.boolean() }),
    shape: "mixed",
  },
  "quote.requested": {
    producers,
    consumers: quoteConsumers,
    data: quote,
    shape: "mixed",
    note: "No amount yet: the vendor has not quoted.",
  },
  "quote.sent": {
    producers,
    consumers: quoteConsumers,
    data: quote.extend({ amountCents: PositiveCents, validUntil: IsoUtc }),
    shape: "mixed",
  },
  "quote.accepted": {
    producers,
    consumers: quoteConsumers,
    data: quote.extend({ amountCents: PositiveCents }),
    shape: "documented",
  },
  "quote.expired": {
    producers,
    consumers: quoteConsumers,
    /** Absent when the request expired before the vendor quoted. */
    data: quote.extend({ amountCents: PositiveCents.optional() }),
    shape: "mixed",
  },
});
