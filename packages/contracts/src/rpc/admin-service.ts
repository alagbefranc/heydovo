import { z } from "zod";

import { Actor, ReviewItemKind, StaffActor } from "../common/domain";
import {
  AuthUserId,
  E164,
  IdempotencyKey,
  IsoUtc,
  page,
  PageRequest,
  text,
  Uuid,
} from "../common/primitives";
import { defineMethods, viaStaffSession } from "./define";

/**
 * admin-service: the admin portal's backend. Only the review queue has named methods so far
 * (docs/ALGORITHMS.md §18); settings, flags, regions, the audit log, chargeback evidence and the
 * reports are added when they get names. Lifting a block and approving a refund go from the staff
 * member's own session to auth-security, never through here.
 */

export const ReviewItemStatus = z
  .enum(["open", "in_review", "resolved"])
  .meta({ id: "ReviewItemStatus" });

/** What a review item is about. */
export const ReviewSubjectType = z
  .enum(["user", "staff_phone", "vendor", "order", "booking", "chargeback_case"])
  .meta({ id: "ReviewSubjectType" });

/** `review_items` (§18). */
export const ReviewItem = z
  .object({
    id: Uuid,
    kind: ReviewItemKind,
    subjectType: ReviewSubjectType,
    /** An id, or the phone number when the subject is a staff phone. */
    subjectId: z.union([Uuid, E164]),
    openedBy: Actor,
    reason: text(500),
    status: ReviewItemStatus,
    /** The staff member working on it. */
    assigneeId: AuthUserId.optional(),
    slaDueAt: IsoUtc,
    resolution: text(1000).optional(),
    createdAt: IsoUtc,
    resolvedAt: IsoUtc.optional(),
  })
  .meta({ id: "ReviewItem" });

const roles = ["owner", "support", "ops", "finance"] as const;
const note =
  "[CONFIRM] which staff roles see and act on which review kinds; every role is let through here and admin-service filters by kind. `actor` is the signed-in staff member, built by api-gateway (AUTH.md §6).";

export const adminServiceMethods = defineMethods("admin-service", {
  listReviewItems: {
    kind: "read",
    callers: [],
    web: viaStaffSession(roles, { supplied: ["actor"] }),
    input: z.strictObject({
      actor: StaffActor,
      status: ReviewItemStatus.optional(),
      kind: ReviewItemKind.optional(),
      /** "me": assigned to the caller. "none": nobody has it yet. */
      assignee: z.enum(["me", "none", "anyone"]).default("anyone"),
      page: PageRequest.prefault({}),
    }),
    output: page(ReviewItem),
    errors: ["FORBIDDEN", "VALIDATION_FAILED"],
    shape: "designed",
    note,
  },

  assignReviewItem: {
    kind: "write",
    callers: [],
    web: viaStaffSession(roles, { supplied: ["actor"] }),
    input: z.strictObject({
      actor: StaffActor,
      reviewItemId: Uuid,
      /** The staff member who takes it: the caller or a colleague. */
      assigneeId: AuthUserId,
      idempotencyKey: IdempotencyKey,
    }),
    /** The item moves to `in_review`. */
    output: ReviewItem,
    errors: ["NOT_FOUND", "FORBIDDEN", "INVALID_TRANSITION"],
    shape: "designed",
    note,
  },

  resolveReviewItem: {
    kind: "write",
    callers: [],
    web: viaStaffSession(roles, { supplied: ["actor"] }),
    input: z.strictObject({
      actor: StaffActor,
      reviewItemId: Uuid,
      resolution: text(1000),
      idempotencyKey: IdempotencyKey,
    }),
    output: ReviewItem,
    errors: ["NOT_FOUND", "FORBIDDEN", "INVALID_TRANSITION"],
    shape: "designed",
    note: `${note} Resolving only records the outcome and the audit entry: a lift, refund or over-cap decision is its own call (auth-security liftBlock, wallet refund, order-booking decideDeliveryOverCap).`,
  },
});
