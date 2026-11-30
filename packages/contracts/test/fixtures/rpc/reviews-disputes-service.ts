import type { z } from "zod";

import type { reviewsDisputesMethods } from "../../../src/rpc/reviews-disputes-service";
import { id, sample } from "../sample";
import type { RpcFixtures } from "../types";

type In<M extends keyof typeof reviewsDisputesMethods> = z.input<
  (typeof reviewsDisputesMethods)[M]["input"]
>;

const key = sample.idempotencyKey;
const reviewId = id(80);
const disputeId = id(81);
const portalActor = sample.portalActor;
const review = {
  userId: sample.userId,
  refType: "order",
  refId: sample.orderId,
  rating: 5,
  text: "Fresh and on time",
  lang: "en",
  idempotencyKey: key,
} as const;
const reply = {
  reviewId,
  actor: portalActor,
  text: "Thank you!",
  idempotencyKey: key,
} as const;
const dispute: In<"openDispute"> = {
  userId: sample.userId,
  refType: "order",
  refId: sample.orderId,
  reason: "missing",
  description: "The egusi was not in the bag",
  evidenceKeys: ["disputes/81/bag.jpg"],
  idempotencyKey: key,
};
const message = {
  disputeId,
  author: { type: "vendor", actor: portalActor },
  text: "We will refund the missing item",
  idempotencyKey: key,
} as const;
const resolve: In<"resolveDispute"> = {
  disputeId,
  outcome: "partial_refund",
  refundCents: 749,
  liable: "vendor",
  note: "Item confirmed missing",
  actor: sample.staffActor,
  approvalIds: [sample.approvalId],
  idempotencyKey: key,
};

export const reviewsDisputesRpcFixtures: RpcFixtures<typeof reviewsDisputesMethods> = {
  createReview: {
    input: {
      valid: [
        review,
        { ...review, refType: "booking", refId: sample.bookingId, rating: 1, text: undefined },
      ],
      invalid: [
        { ...review, rating: 0 },
        { ...review, rating: 4.5 },
        { ...review, idempotencyKey: undefined },
        { ...review, vendorId: sample.vendorId },
      ],
    },
    output: {
      valid: [
        { reviewId, status: "published" },
        { reviewId, status: "hidden" },
      ],
      invalid: [{ reviewId, status: "pending" }, { status: "published" }],
    },
  },
  replyToReview: {
    input: {
      valid: [reply],
      invalid: [
        { ...reply, text: "" },
        { ...reply, idempotencyKey: undefined },
        { ...reply, actor: undefined },
      ],
    },
    output: {
      valid: [{ reviewId, repliedAt: sample.time }],
      invalid: [{ reviewId }, { reviewId, repliedAt: "now" }],
    },
  },
  listVendorReviews: {
    input: {
      valid: [
        { actor: portalActor },
        {
          actor: portalActor,
          status: ["published"],
          period: { from: "2026-11-01", to: "2026-11-29" },
          page: { limit: 20 },
        },
      ],
      invalid: [
        { vendorId: sample.vendorId },
        { actor: portalActor, status: ["deleted"] },
        { actor: portalActor, page: { limit: 51 } },
      ],
    },
    output: {
      valid: [
        {
          items: [
            {
              reviewId,
              refType: "order",
              ref: sample.orderRef,
              rating: 5,
              text: "Fresh and fast",
              status: "published",
              createdAt: sample.time,
              reply: { text: "Thank you!", repliedAt: sample.later },
            },
          ],
        },
        { items: [], nextCursor: "c4" },
      ],
      invalid: [
        {
          items: [
            {
              reviewId,
              refType: "order",
              ref: sample.orderRef,
              rating: 6,
              status: "published",
              createdAt: sample.time,
            },
          ],
        },
        {},
      ],
    },
  },
  hideReview: {
    input: {
      valid: [
        {
          reviewId,
          reason: "Contains a phone number",
          actor: sample.staffActor,
          idempotencyKey: key,
        },
      ],
      invalid: [
        { reviewId, actor: sample.staffActor, idempotencyKey: key },
        { reviewId, reason: "x", actor: sample.staffActor },
      ],
    },
    output: {
      valid: [{ reviewId, status: "hidden" }],
      invalid: [{ reviewId, status: "published" }, {}],
    },
  },
  openDispute: {
    input: {
      valid: [
        dispute,
        {
          ...dispute,
          refType: "booking",
          refId: sample.bookingId,
          reason: "no_show",
          evidenceKeys: [],
        },
      ],
      invalid: [
        { ...dispute, reason: "late" },
        { ...dispute, idempotencyKey: undefined },
        { ...dispute, description: undefined },
        { ...dispute, refundCents: 749 },
      ],
    },
    output: {
      valid: [{ disputeId, status: "open", slaDueAt: sample.later }],
      invalid: [
        { disputeId, status: "closed", slaDueAt: sample.later },
        { disputeId, status: "open" },
      ],
    },
  },
  addDisputeMessage: {
    input: {
      valid: [
        message,
        {
          ...message,
          author: { type: "customer", userId: sample.userId },
          evidenceKeys: ["disputes/81/2.jpg"],
        },
        { ...message, author: { type: "staff", actor: sample.staffActor } },
      ],
      invalid: [
        { ...message, author: { type: "courier", id: id(62) } },
        { ...message, author: { type: "vendor", vendorId: sample.vendorId } },
        { ...message, idempotencyKey: undefined },
        { ...message, text: "" },
      ],
    },
    output: {
      valid: [{ disputeId, status: "awaiting_customer", at: sample.time }],
      invalid: [{ disputeId, status: "waiting", at: sample.time }, { disputeId }],
    },
  },
  resolveDispute: {
    input: {
      valid: [
        resolve,
        {
          ...resolve,
          outcome: "none",
          refundCents: 0,
          liable: "platform",
          approvalIds: undefined,
        },
        {
          ...resolve,
          outcome: "full_refund",
          refundCents: 3564,
          approvalIds: [sample.approvalId, "Yk3Jq8sVb2Lk9XwYt5RzPa"],
        },
      ],
      invalid: [
        { ...resolve, approvalIds: undefined },
        { ...resolve, outcome: "replacement" },
        { ...resolve, outcome: "full_refund", refundCents: 0 },
        { ...resolve, refundCents: -749 },
        { ...resolve, liable: "customer" },
        { ...resolve, idempotencyKey: undefined },
      ],
    },
    output: {
      valid: [
        { disputeId, status: "resolved", outcome: "partial_refund", refundCents: 749 },
        { disputeId, status: "rejected", outcome: "none", refundCents: 0 },
      ],
      invalid: [
        { disputeId, status: "open", outcome: "none", refundCents: 0 },
        { disputeId, status: "resolved", outcome: "partial_refund", refundCents: 7.49 },
      ],
    },
  },
};
