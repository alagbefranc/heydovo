import type { catalogueQuotesEvents } from "../../../src/events/catalogue-quotes-service";
import { id, sample } from "../sample";
import type { EventFixtures } from "../types";

const quote = {
  quoteId: id(70),
  userId: sample.userId,
  vendorId: sample.vendorId,
  serviceId: id(71),
} as const;

export const catalogueQuotesEventFixtures: EventFixtures<typeof catalogueQuotesEvents> = {
  "stock.changed": {
    valid: [{ productId: sample.productId, vendorId: sample.vendorId, inStock: false }],
    invalid: [
      { productId: sample.productId, vendorId: sample.vendorId },
      { productId: sample.productId, vendorId: sample.vendorId, inStock: "no" },
      { productId: "garri", vendorId: sample.vendorId, inStock: true },
    ],
  },
  "quote.requested": {
    valid: [quote, { ...quote, serviceId: undefined }],
    invalid: [
      { ...quote, userId: undefined },
      { ...quote, quoteId: "q1" },
    ],
  },
  "quote.sent": {
    valid: [{ ...quote, amountCents: 28000, validUntil: sample.later }],
    invalid: [
      { ...quote, amountCents: 0, validUntil: sample.later },
      { ...quote, amountCents: 28000 },
      { ...quote, amountCents: 280.5, validUntil: sample.later },
    ],
  },
  "quote.accepted": {
    valid: [{ ...quote, amountCents: 28000 }],
    invalid: [quote, { ...quote, amountCents: -28000 }],
  },
  "quote.expired": {
    valid: [quote, { ...quote, amountCents: 28000 }],
    invalid: [
      { ...quote, amountCents: 0 },
      { ...quote, vendorId: undefined },
    ],
  },
};
