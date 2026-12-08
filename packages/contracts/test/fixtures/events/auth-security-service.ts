import type { authSecurityEvents } from "../../../src/events/auth-security-service";
import { id, sample } from "../sample";
import type { EventFixtures } from "../types";

const verified = {
  userId: sample.userId,
  linkId: id(50),
  approvalId: sample.approvalId,
  refType: "order",
  refId: sample.orderId,
  amountCents: 3564,
  summaryHash: sample.summaryHash,
} as const;
const block = { subjectType: "user", subjectId: sample.userId, kind: "frozen" } as const;

export const authSecurityEventFixtures: EventFixtures<typeof authSecurityEvents> = {
  "auth.phone_verified": {
    valid: [
      { userId: sample.userId, phoneE164: sample.phone },
      { userId: sample.userId, phoneE164: sample.phone, holderUserId: sample.userId },
    ],
    invalid: [
      { userId: sample.userId },
      { userId: sample.userId, phoneE164: "416-555-0121" },
      { userId: sample.userId, phoneE164: sample.phone, holderUserId: "u1" },
    ],
  },
  "pin.set": { valid: [{ userId: sample.userId }], invalid: [{}, { userId: "u1" }] },
  "pin.reset": {
    valid: [{ userId: sample.userId }, { userId: sample.userId, spendHoldUntil: sample.later }],
    invalid: [
      { spendHoldUntil: sample.later },
      { userId: sample.userId, spendHoldUntil: "tomorrow" },
    ],
  },
  "pin.verified": {
    valid: [
      verified,
      { ...verified, refType: "booking", refId: sample.bookingId },
      { ...verified, savedCardId: id(22), pointsUsed: 2 },
      { ...verified, refType: "booking", refId: sample.bookingId, purpose: "final_price" },
      { ...verified, refType: "booking", refId: sample.bookingId, purpose: "late_cancel" },
    ],
    invalid: [
      { ...verified, pointsUsed: 4 },
      { ...verified, savedCardId: "pm_123" },
      { ...verified, approvalId: undefined },
      { ...verified, summaryHash: "abc" },
      { ...verified, amountCents: 0 },
      { ...verified, refType: "topup" },
      { ...verified, linkId: undefined },
      { ...verified, purpose: "vault" },
    ],
  },
  "pin.failed": {
    valid: [{ userId: sample.userId, attemptsLeft: 3 }],
    invalid: [{ userId: sample.userId }, { userId: sample.userId, attemptsLeft: -1 }],
  },
  "pin.locked": {
    valid: [{ userId: sample.userId, attemptsLeft: 0 }],
    invalid: [{ userId: sample.userId, attemptsLeft: 1 }, { attemptsLeft: 0 }],
  },
  "auth.reverify_required": {
    valid: [{ userId: sample.userId, reason: "secret_exposed" }],
    invalid: [{ userId: sample.userId, reason: "boredom" }, { reason: "inactivity" }],
  },
  "security.factor_added": {
    valid: [
      { userId: sample.userId, factor: "passkey" },
      { userId: sample.userId, factor: "email" },
    ],
    invalid: [{ userId: sample.userId }, { userId: sample.userId, factor: "pin" }],
  },
  "security.factor_changed": {
    valid: [
      { userId: sample.userId, factor: "passkey", change: "added" },
      { userId: sample.userId, factor: "email", change: "removed" },
      // The confirmed address when the change was made, which the alert goes to (D-099 item 1).
      {
        userId: sample.userId,
        factor: "email",
        change: "added",
        addressHash: "ab".repeat(32),
        addressKeyVersion: 1,
      },
    ],
    invalid: [
      { userId: sample.userId, factor: "email" },
      { userId: sample.userId, factor: "email", change: "reverted" },
      {
        userId: sample.userId,
        factor: "email",
        change: "added",
        addressHash: "person@example.com",
        addressKeyVersion: 1,
      },
    ],
  },
  "security.block_set": {
    valid: [
      block,
      { ...block, until: sample.later },
      { ...block, cause: "not_me" },
      {
        subjectType: "staff_phone",
        subjectId: sample.vendorPhone,
        kind: "step_up",
        until: sample.later,
      },
    ],
    invalid: [
      { ...block, kind: "banned" },
      { ...block, kind: "coded_lock" },
      { ...block, subjectId: "someone" },
      { ...block, cause: "wrong_pin" },
      { subjectType: "vendor", subjectId: sample.vendorId, kind: "frozen" },
    ],
  },
  "security.block_lifted": {
    valid: [block, { ...block, liftedBy: "3b241101-e2bb-4255-8caf-4136c566a962" }],
    invalid: [{ ...block, liftedBy: "Ama" }, { kind: "frozen" }],
  },
};
