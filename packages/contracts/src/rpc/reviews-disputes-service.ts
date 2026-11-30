import { z } from "zod";

import { RefType, StaffActor, VendorActor } from "../common/domain";
import {
  ApprovalId,
  Cents,
  IdempotencyKey,
  IsoUtc,
  Locale,
  OrderRef,
  page,
  Period,
  text,
  Uuid,
} from "../common/primitives";
import { defineMethods, VendorPageRequest, viaVendorSession } from "./define";

/**
 * reviews-disputes-service: ratings, vendor replies and dispute cases whose outcomes drive refunds
 * (services/reviews-disputes-service/CLAUDE.md; docs/ALGORITHMS.md §12, §20). It moves no money:
 * order-booking requests the refund from `dispute.resolved`.
 */

export const CustomerReviewStatus = z.enum(["published", "hidden"]).meta({
  id: "CustomerReviewStatus",
});

export const DisputeReason = z
  .enum(["missing", "wrong", "damaged", "spoiled", "not_delivered", "quality", "no_show", "other"])
  .meta({ id: "DisputeReason" });

export const DisputeStatus = z
  .enum(["open", "awaiting_vendor", "awaiting_customer", "resolved", "rejected"])
  .meta({ id: "DisputeStatus" });

export const DisputeOutcome = z
  .enum(["full_refund", "partial_refund", "replacement", "none"])
  .meta({ id: "DisputeOutcome" });

export const DisputeLiableParty = z
  .enum(["vendor", "courier", "platform"])
  .meta({ id: "DisputeLiableParty" });

/** Who wrote a dispute message. For a vendor, the staff member and the door (§17). */
export const DisputeAuthor = z
  .discriminatedUnion("type", [
    z.strictObject({ type: z.literal("customer"), userId: Uuid }),
    z.strictObject({ type: z.literal("vendor"), actor: VendorActor }),
    z.strictObject({ type: z.literal("staff"), actor: StaffActor }),
  ])
  .meta({ id: "DisputeAuthor" });

const R2Key = text(300);

export const reviewsDisputesMethods = defineMethods("reviews-disputes-service", {
  createReview: {
    kind: "write",
    callers: ["agent-orchestrator"],
    input: z.strictObject({
      userId: Uuid,
      refType: RefType,
      refId: Uuid,
      rating: z.int().min(1).max(5),
      text: text(1000).optional(),
      lang: Locale.optional(),
      idempotencyKey: IdempotencyKey,
    }),
    /** `hidden` when the moderation filter holds it for review (abuse, personal data). */
    output: z.object({ reviewId: Uuid, status: CustomerReviewStatus }),
    errors: ["NOT_ELIGIBLE", "CONFLICT", "NOT_FOUND", "FORBIDDEN"],
    shape: "designed",
    note: "NOT_ELIGIBLE: the order or job is not COMPLETED. CONFLICT: it already has a review (one per ref).",
  },

  replyToReview: {
    kind: "write",
    callers: [],
    web: viaVendorSession(["owner", "manager"], { supplied: ["actor"] }),
    input: z.strictObject({
      reviewId: Uuid,
      actor: VendorActor,
      text: text(1000),
      idempotencyKey: IdempotencyKey,
    }),
    output: z.object({ reviewId: Uuid, repliedAt: IsoUtc }),
    errors: ["NOT_FOUND", "CONFLICT", "FORBIDDEN"],
    shape: "designed",
    note: "One reply per review: a second is CONFLICT. The reply goes through the same moderation filter. [CONFIRM] whether staff may reply too (designed: owner and manager).",
  },

  listVendorReviews: {
    kind: "read",
    callers: [],
    web: viaVendorSession(["owner", "manager"], { supplied: ["actor"] }),
    input: z.strictObject({
      actor: VendorActor,
      status: z.array(CustomerReviewStatus).min(1).max(2).optional(),
      period: Period.optional(),
      page: VendorPageRequest.prefault({}),
    }),
    /** Never who wrote it beyond a first name: reviews show as from a customer. */
    output: page(
      z.object({
        reviewId: Uuid,
        refType: RefType,
        ref: OrderRef,
        rating: z.int().min(1).max(5),
        text: text(1000).optional(),
        status: CustomerReviewStatus,
        createdAt: IsoUtc,
        reply: z.object({ text: text(1000), repliedAt: IsoUtc }).optional(),
      }),
    ),
    errors: ["FORBIDDEN"],
    shape: "designed",
  },

  hideReview: {
    kind: "write",
    callers: ["admin-service"],
    input: z.strictObject({
      reviewId: Uuid,
      reason: text(300),
      actor: StaffActor,
      idempotencyKey: IdempotencyKey,
    }),
    output: z.object({ reviewId: Uuid, status: z.literal("hidden") }),
    errors: ["NOT_FOUND"],
    shape: "designed",
  },

  openDispute: {
    kind: "write",
    callers: ["agent-orchestrator"],
    input: z.strictObject({
      userId: Uuid,
      refType: RefType,
      refId: Uuid,
      reason: DisputeReason,
      description: text(2000),
      evidenceKeys: z.array(R2Key).max(10),
      idempotencyKey: IdempotencyKey,
    }),
    output: z.object({ disputeId: Uuid, status: DisputeStatus, slaDueAt: IsoUtc }),
    errors: ["NOT_ELIGIBLE", "CONFLICT", "NOT_FOUND", "FORBIDDEN"],
    shape: "designed",
    note: "NOT_ELIGIBLE: outside the window (24 h products, 7 days trades). [CONFIRM] whether a photo is required for missing/wrong/damaged/spoiled items (§12 says 'with photo').",
  },

  addDisputeMessage: {
    kind: "write",
    callers: ["agent-orchestrator", "admin-service"],
    // The vendor portal's dispute thread: api-gateway builds `author` from the session
    // ({type: "vendor", actor} with the verified vendor actor).
    web: viaVendorSession(["owner", "manager"], { supplied: ["author"] }),
    input: z.strictObject({
      disputeId: Uuid,
      author: DisputeAuthor,
      text: text(2000),
      evidenceKeys: z.array(R2Key).max(10).optional(),
      idempotencyKey: IdempotencyKey,
    }),
    output: z.object({ disputeId: Uuid, status: DisputeStatus, at: IsoUtc }),
    errors: ["NOT_FOUND", "FORBIDDEN", "INVALID_TRANSITION"],
    shape: "designed",
    note: "Web-facing for the vendor portal Disputes page (48 h vendor response window). INVALID_TRANSITION on a resolved or rejected dispute.",
  },

  resolveDispute: {
    kind: "write",
    callers: ["admin-service"],
    input: z
      .strictObject({
        disputeId: Uuid,
        outcome: DisputeOutcome,
        refundCents: Cents,
        liable: DisputeLiableParty,
        note: text(1000),
        actor: StaffActor,
        /** Staff approval ids (§20): required when the outcome refunds. */
        approvalIds: z.array(ApprovalId).min(1).max(2).optional(),
        idempotencyKey: IdempotencyKey,
      })
      .refine(
        (input) =>
          (input.outcome === "full_refund" || input.outcome === "partial_refund") ===
          input.refundCents > 0,
        { message: "Only a refund outcome has refundCents above 0", path: ["refundCents"] },
      )
      .refine((input) => input.refundCents === 0 || input.approvalIds !== undefined, {
        message: "A refund decided by a person needs staff approval ids",
        path: ["approvalIds"],
      }),
    output: z.object({
      disputeId: Uuid,
      status: z.enum(["resolved", "rejected"]),
      outcome: DisputeOutcome,
      refundCents: Cents,
    }),
    errors: ["NOT_FOUND", "INVALID_TRANSITION", "STAFF_APPROVAL_REQUIRED"],
    sensitive: ["approvalIds"],
    shape: "mixed",
    note: "This service only records and forwards the approval ids; the wallet redeems them with auth-security when order-booking asks for the refund. The amount is bounded by what was paid there, not here. Outcome `none` gives status `rejected`.",
  },
});
