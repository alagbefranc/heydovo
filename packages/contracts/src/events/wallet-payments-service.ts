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
  "wallet.closed": {
    producers,
    consumers: ["user-service", "notification-service"],
    data: z.object({ userId: Uuid, refundedCents: Cents, remainderCents: Cents }),
    shape: "documented",
  },
});
