import type { adminServiceMethods } from "../../../src/rpc/admin-service";
import { id, sample } from "../sample";
import type { RpcFixtures } from "../types";

const key = sample.idempotencyKey;
const item = {
  id: id(60),
  kind: "not_me",
  subjectType: "user",
  subjectId: sample.userId,
  openedBy: { kind: "system" },
  reason: "Owner tapped This wasn't me after a PIN change",
  status: "open",
  slaDueAt: sample.later,
  createdAt: sample.time,
} as const;
const resolved = {
  ...item,
  status: "resolved",
  assigneeId: id(61),
  resolution: "Identity checked; block lifted with a second approver",
  resolvedAt: sample.later,
} as const;

export const adminServiceRpcFixtures: RpcFixtures<typeof adminServiceMethods> = {
  listReviewItems: {
    input: {
      valid: [
        { staffId: sample.staffId },
        {
          staffId: sample.staffId,
          status: "open",
          kind: "delivery_over_cap",
          assignee: "me",
          page: { limit: 50 },
        },
      ],
      invalid: [
        {},
        { staffId: sample.staffId, kind: "parking_ticket" },
        { staffId: sample.staffId, assignee: "everyone" },
        { staffId: sample.staffId, page: { limit: 500 } },
      ],
    },
    output: {
      valid: [{ items: [item, resolved] }, { items: [], nextCursor: "c2" }],
      invalid: [
        { items: [{ ...item, status: "closed" }] },
        { items: [{ ...item, slaDueAt: "soon" }] },
      ],
    },
  },
  assignReviewItem: {
    input: {
      valid: [
        {
          staffId: sample.staffId,
          reviewItemId: id(60),
          assigneeId: sample.staffId,
          idempotencyKey: key,
        },
        { staffId: sample.staffId, reviewItemId: id(60), assigneeId: id(61), idempotencyKey: key },
      ],
      invalid: [
        { staffId: sample.staffId, reviewItemId: id(60), assigneeId: id(61) },
        { staffId: sample.staffId, reviewItemId: id(60), idempotencyKey: key },
        { reviewItemId: id(60), assigneeId: id(61), idempotencyKey: key },
      ],
    },
    output: {
      valid: [{ ...item, status: "in_review", assigneeId: sample.staffId }],
      invalid: [
        { ...item, assigneeId: "ama" },
        { ...item, kind: undefined },
      ],
    },
  },
  resolveReviewItem: {
    input: {
      valid: [
        {
          staffId: sample.staffId,
          reviewItemId: id(60),
          resolution: "Customer confirmed by email; unfrozen",
          idempotencyKey: key,
        },
      ],
      invalid: [
        { staffId: sample.staffId, reviewItemId: id(60), resolution: "", idempotencyKey: key },
        { staffId: sample.staffId, reviewItemId: id(60), resolution: "Done" },
        {
          staffId: sample.staffId,
          reviewItemId: id(60),
          resolution: "Done",
          approvalIds: [sample.approvalId],
          idempotencyKey: key,
        },
      ],
    },
    output: {
      valid: [resolved],
      invalid: [{ ...resolved, resolution: "x".repeat(1001) }, {}],
    },
  },
};
