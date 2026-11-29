import type { z } from "zod";

import type { reviewsDisputesEvents } from "../../../src/events/reviews-disputes-service";
import { id, sample } from "../sample";
import type { EventFixtures } from "../types";

type Data<T extends keyof typeof reviewsDisputesEvents> = z.input<
  (typeof reviewsDisputesEvents)[T]["data"]
>;

const review = {
  reviewId: id(80),
  vendorId: sample.vendorId,
  refType: "order",
  refId: sample.orderId,
  rating: 5,
} as const;
const dispute = {
  disputeId: id(81),
  refType: "order",
  refId: sample.orderId,
  vendorId: sample.vendorId,
} as const;
const resolved: Data<"dispute.resolved"> = {
  ...dispute,
  outcome: "partial_refund",
  refundCents: 749,
  liable: "vendor",
  approvalIds: [sample.approvalId],
};

export const reviewsDisputesEventFixtures: EventFixtures<typeof reviewsDisputesEvents> = {
  "review.created": {
    valid: [
      { ...review, status: "published" },
      { ...review, rating: 1, status: "hidden" },
    ],
    invalid: [
      { ...review, rating: 6, status: "published" },
      { ...review, status: "draft" },
      { ...review, vendorId: undefined, status: "published" },
    ],
  },
  "review.hidden": {
    valid: [review],
    invalid: [
      { ...review, rating: 0 },
      { ...review, reviewId: undefined },
    ],
  },
  "dispute.opened": {
    valid: [{ ...dispute, userId: sample.userId, reason: "damaged", slaDueAt: sample.later }],
    invalid: [
      { ...dispute, userId: sample.userId, reason: "late", slaDueAt: sample.later },
      { ...dispute, userId: sample.userId, reason: "damaged" },
      {
        ...dispute,
        refType: "topup",
        userId: sample.userId,
        reason: "damaged",
        slaDueAt: sample.later,
      },
    ],
  },
  "dispute.updated": {
    valid: [{ ...dispute, status: "awaiting_vendor" }],
    invalid: [{ ...dispute, status: "escalated" }, dispute],
  },
  "dispute.resolved": {
    valid: [resolved, { ...dispute, outcome: "none", refundCents: 0, liable: "platform" }],
    invalid: [
      { ...resolved, refundCents: -749 },
      { ...resolved, liable: "customer" },
      { ...resolved, approvalIds: [] },
    ],
  },
};
