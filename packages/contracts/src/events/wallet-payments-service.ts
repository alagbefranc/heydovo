import { z } from "zod";

import { RefType } from "../common/domain";
import { Cents, IsoUtc, Period, PositiveCents, text, Uuid } from "../common/primitives";
import { RefundDestination, RefundReasonKind } from "../rpc/wallet-payments-service";
import { defineEvents } from "./define";

/**
 * Only wallet-payments-service may publish these (docs/ALGORITHMS.md §8). They report what the
 * ledger already did: no consumer ever moves money because of an event.
 */
const producers = ["wallet-payments-service"] as const;

const payment = z.object({
  userId: Uuid,
  refType: RefType,
  refId: Uuid,
  amountCents: PositiveCents,
  /** "link": paid by card through a payment link. "wallet": taken from the wallet. */
  method: z.enum(["link", "wallet"]),
});

const hold = z.object({
  holdId: Uuid,
  userId: Uuid,
  refType: RefType,
  refId: Uuid,
  amountCents: PositiveCents,
});

const payout = z.object({
  payoutId: Uuid,
  vendorId: Uuid,
  amountCents: PositiveCents,
  period: Period,
});

export const walletPaymentsEvents = defineEvents({
  "payment.succeeded": {
    producers,
    consumers: ["order-booking-service", "agent-orchestrator"],
    data: payment,
    shape: "mixed",
  },
  "payment.failed": {
    producers,
    consumers: ["order-booking-service", "agent-orchestrator"],
    data: payment.extend({ reasonCode: text(60) }),
    shape: "mixed",
  },
  "wallet.topped_up": {
    // Goes with top-ups (D-089, D-156): nothing publishes it any more; removed once no consumer reads it.
    producers,
    consumers: ["agent-orchestrator", "analytics-service"],
    data: z.object({ userId: Uuid, amountCents: PositiveCents, balanceCents: Cents }),
    shape: "documented",
  },
  "hold.created": {
    producers,
    consumers: ["order-booking-service", "analytics-service"],
    data: hold,
    shape: "mixed",
  },
  "hold.captured": {
    producers,
    consumers: ["order-booking-service", "analytics-service"],
    data: hold,
    shape: "mixed",
  },
  "hold.released": {
    producers,
    consumers: ["order-booking-service", "analytics-service"],
    data: hold,
    shape: "mixed",
  },
  "refund.issued": {
    producers,
    consumers: ["agent-orchestrator", "notification-service", "analytics-service"],
    data: z.object({
      refundId: Uuid,
      userId: Uuid,
      refType: RefType,
      refId: Uuid,
      amountCents: PositiveCents,
      destination: RefundDestination,
      reasonKind: RefundReasonKind,
    }),
    shape: "mixed",
  },
  "refund.review_required": {
    producers,
    consumers: ["admin-service", "analytics-service"],
    /**
     * A photo refund over the customer's automatic limit (D-038): nothing moved, admin-service opens
     * a `photo_refund_review` item and staff decide. The window totals include this refund.
     * admin-service also flags customers whose photo refunds repeat across vendors.
     */
    data: z.object({
      userId: Uuid,
      refType: RefType,
      refId: Uuid,
      itemId: Uuid.optional(),
      amountCents: PositiveCents,
      countInWindow: z.int().min(1),
      centsInWindow: PositiveCents,
    }),
    shape: "designed",
  },
  "payout.sent": {
    producers,
    consumers: ["notification-service", "admin-service"],
    data: payout,
    shape: "mixed",
  },
  "payout.failed": {
    producers,
    consumers: ["notification-service", "admin-service"],
    data: payout.extend({ reasonCode: text(60) }),
    shape: "mixed",
  },
  "chargeback.opened": {
    producers,
    consumers: ["admin-service", "reviews-disputes-service"],
    data: z.object({
      caseId: Uuid,
      userId: Uuid,
      refType: z.enum(["order", "booking", "topup"]),
      refId: Uuid,
      amountCents: PositiveCents,
      evidenceDueAt: IsoUtc,
    }),
    shape: "mixed",
  },
  "chargeback.closed": {
    producers,
    consumers: ["admin-service", "reviews-disputes-service"],
    data: z.object({ caseId: Uuid, outcome: z.enum(["won", "lost"]), amountCents: PositiveCents }),
    shape: "documented",
  },
  "payout_account.changed": {
    producers,
    consumers: ["notification-service", "admin-service"],
    /** The vendor's payout account was set up or changed: the owner is emailed every time (answer 3, 2026-11-30). */
    data: z.object({ vendorId: Uuid, changedAt: IsoUtc }),
    shape: "designed",
  },
  "wallet.closed": {
    // Goes with closeWallet (D-089, D-156); removed once no consumer reads it.
    producers,
    consumers: ["user-service", "notification-service"],
    data: z.object({ userId: Uuid, refundedCents: Cents, remainderCents: Cents }),
    shape: "documented",
  },
});
