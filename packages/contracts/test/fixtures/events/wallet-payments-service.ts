import type { walletPaymentsEvents } from "../../../src/events/wallet-payments-service";
import { id, sample } from "../sample";
import type { EventFixtures } from "../types";

const payment = {
  userId: sample.userId,
  refType: "order",
  refId: sample.orderId,
  amountCents: 2710,
  method: "link",
} as const;
const hold = {
  holdId: id(20),
  userId: sample.userId,
  refType: "order",
  refId: sample.orderId,
  amountCents: 3564,
} as const;
const payout = {
  payoutId: id(21),
  vendorId: sample.vendorId,
  amountCents: 228269,
  period: { from: "2026-11-16", to: "2026-11-22" },
} as const;

export const walletPaymentsEventFixtures: EventFixtures<typeof walletPaymentsEvents> = {
  "payment.succeeded": {
    valid: [payment, { ...payment, refType: "booking", refId: sample.bookingId, method: "wallet" }],
    invalid: [
      { ...payment, amountCents: 0 },
      { ...payment, method: "cash" },
      { ...payment, refType: "topup" },
      { ...payment, userId: undefined },
    ],
  },
  "payment.failed": {
    valid: [{ ...payment, reasonCode: "card_declined" }],
    invalid: [payment, { ...payment, reasonCode: "" }],
  },
  "wallet.topped_up": {
    valid: [{ userId: sample.userId, amountCents: 5000, balanceCents: 6000 }],
    invalid: [
      { userId: sample.userId, amountCents: 5000 },
      { userId: sample.userId, amountCents: 50.5, balanceCents: 6000 },
      { userId: sample.userId, amountCents: 5000, balanceCents: -1 },
    ],
  },
  "hold.created": {
    valid: [hold],
    invalid: [
      { ...hold, amountCents: -3564 },
      { ...hold, holdId: "h1" },
    ],
  },
  "hold.captured": {
    valid: [hold],
    invalid: [
      { ...hold, refType: "wallet" },
      { ...hold, refId: undefined },
    ],
  },
  "hold.released": { valid: [hold], invalid: [{ ...hold, amountCents: "3564" }, {}] },
  "refund.issued": {
    valid: [
      {
        refundId: id(22),
        userId: sample.userId,
        refType: "order",
        refId: sample.orderId,
        amountCents: 749,
        destination: "wallet",
        reasonKind: "substitution_refused",
      },
    ],
    invalid: [
      {
        refundId: id(22),
        userId: sample.userId,
        refType: "order",
        refId: sample.orderId,
        amountCents: 749,
        destination: "cheque",
        reasonKind: "goodwill",
      },
      {
        refundId: id(22),
        userId: sample.userId,
        refType: "order",
        refId: sample.orderId,
        amountCents: 749,
        destination: "card",
        reasonKind: "because",
      },
    ],
  },
  "payout.sent": {
    valid: [payout],
    invalid: [
      { ...payout, period: { from: "2026-11-22", to: "2026-11-16" } },
      { ...payout, amountCents: 0 },
    ],
  },
  "payout.failed": { valid: [{ ...payout, reasonCode: "account_closed" }], invalid: [payout] },
  "chargeback.opened": {
    valid: [
      {
        caseId: id(23),
        userId: sample.userId,
        refType: "topup",
        refId: id(24),
        amountCents: 5000,
        evidenceDueAt: sample.later,
      },
    ],
    invalid: [
      { caseId: id(23), userId: sample.userId, refType: "topup", refId: id(24), amountCents: 5000 },
      {
        caseId: id(23),
        userId: sample.userId,
        refType: "gift",
        refId: id(24),
        amountCents: 5000,
        evidenceDueAt: sample.later,
      },
    ],
  },
  "chargeback.closed": {
    valid: [
      { caseId: id(23), outcome: "won", amountCents: 5000 },
      { caseId: id(23), outcome: "lost", amountCents: 5000 },
    ],
    invalid: [
      { caseId: id(23), outcome: "settled", amountCents: 5000 },
      { caseId: id(23), outcome: "won" },
    ],
  },
  "wallet.closed": {
    valid: [{ userId: sample.userId, refundedCents: 1500, remainderCents: 0 }],
    invalid: [
      { userId: sample.userId, refundedCents: 1500 },
      { userId: sample.userId, refundedCents: -1, remainderCents: 0 },
    ],
  },
  "refund.review_required": {
    valid: [
      {
        userId: sample.userId,
        refType: "order",
        refId: sample.orderId,
        itemId: id(30),
        amountCents: 1798,
        countInWindow: 3,
        centsInWindow: 4200,
      },
    ],
    invalid: [
      {
        userId: sample.userId,
        refType: "order",
        refId: sample.orderId,
        amountCents: 1798,
        countInWindow: 0,
        centsInWindow: 4200,
      },
      { userId: sample.userId, refType: "order", refId: sample.orderId, amountCents: 1798 },
    ],
  },
  "payout_account.changed": {
    valid: [{ vendorId: sample.vendorId, changedAt: sample.time }],
    invalid: [{ vendorId: sample.vendorId }, { vendorId: "v1", changedAt: sample.time }],
  },
};
