import { z } from "zod";

import { RefType } from "../common/domain";
import { ApprovalId, Cents, IsoUtc, Uuid } from "../common/primitives";
import {
  CustomerReviewStatus,
  DisputeLiableParty,
  DisputeOutcome,
  DisputeReason,
  DisputeStatus,
} from "../rpc/reviews-disputes-service";
import { defineEvents } from "./define";

/** Only reviews-disputes-service publishes these. No review text or dispute message travels here. */
const producers = ["reviews-disputes-service"] as const;
const reviewConsumers = [
  "vendor-service",
  "catalogue-quotes-service",
  "analytics-service",
] as const;
const disputeConsumers = [
  "order-booking-service",
  "admin-service",
  "notification-service",
] as const;
/** analytics-service counts disputes opened and settled (the owner, 2026-12-23, additive). */
const countedDisputeConsumers = [...disputeConsumers, "analytics-service"] as const;

const review = z.object({
  reviewId: Uuid,
  vendorId: Uuid,
  refType: RefType,
  refId: Uuid,
  rating: z.int().min(1).max(5),
});

const dispute = z.object({
  disputeId: Uuid,
  refType: RefType,
  refId: Uuid,
  vendorId: Uuid,
});

export const reviewsDisputesEvents = defineEvents({
  "review.created": {
    producers,
    consumers: reviewConsumers,
    data: review.extend({ status: CustomerReviewStatus }),
    shape: "mixed",
    note: "A review held by moderation is created `hidden`; stats consumers count only `published`.",
  },
  "review.hidden": {
    producers,
    consumers: reviewConsumers,
    data: review,
    shape: "mixed",
  },
  "dispute.opened": {
    producers,
    consumers: countedDisputeConsumers,
    data: dispute.extend({ userId: Uuid, reason: DisputeReason, slaDueAt: IsoUtc }),
    shape: "mixed",
  },
  "dispute.updated": {
    producers,
    consumers: disputeConsumers,
    data: dispute.extend({ status: DisputeStatus }),
    shape: "mixed",
  },
  "dispute.resolved": {
    producers,
    consumers: countedDisputeConsumers,
    data: dispute.extend({
      outcome: DisputeOutcome,
      refundCents: Cents,
      liable: DisputeLiableParty,
      /**
       * Passed by order-booking to wallet.refund (§20). Present when refundCents > 0.
       * analytics-service drops them on arrival: never stored, never logged.
       */
      approvalIds: z.array(ApprovalId).min(1).max(2).optional(),
    }),
    sensitive: ["approvalIds"],
    shape: "mixed",
    note: "Carries staff approval ids as services/reviews-disputes-service/CLAUDE.md says, which conflicts with src/common/primitives.ts ('never put in an event'). Open question: should order-booking fetch them by RPC instead?",
  },
});
