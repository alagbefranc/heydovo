import { z } from "zod";

import { RefType } from "../common/domain";
import {
  Ack,
  ApprovalId,
  Bps,
  Cents,
  HttpsUrl,
  IdempotencyKey,
  IsoUtc,
  LinkToken,
  page,
  PageRequest,
  Period,
  PositiveCents,
  SessionJwt,
  SignedCents,
  text,
  Uuid,
} from "../common/primitives";
import { defineMethods, viaLink, viaVendorSession } from "./define";

/**
 * wallet-payments-service: the only service that moves money (docs/ALGORITHMS.md §3, §6, §12, §13,
 * §20, §21). `callers` is the allowed-caller table of services/wallet-payments-service/CLAUDE.md:
 * each caller gets its own entrypoint with only its methods, and CI checks the bindings.
 */

/** Why money goes back (§20). The first six follow a rule; the last three are decided by a person. */
export const RefundReasonKind = z
  .enum([
    "customer_cancelled",
    "vendor_declined",
    "auto_cancelled",
    "delivery_failed",
    "substitution_refused",
    "item_issue",
    "dispute_outcome",
    "goodwill",
    "other",
  ])
  .meta({ id: "RefundReasonKind" });

/** Refund reasons that a person decided: these always need staff approval ids. */
export const PERSON_DECIDED_REFUNDS = ["dispute_outcome", "goodwill", "other"] as const;

export const RefundDestination = z.enum(["wallet", "card"]).meta({ id: "RefundDestination" });

/**
 * How a captured hold is split (§3, §6). The wallet checks that the lines add up to the hold and
 * posts the delivery subsidy itself from the two delivery fees.
 */
export const CaptureSplits = z
  .strictObject({
    vendorId: Uuid,
    itemsSubtotalCents: Cents,
    /** Item tax the vendor remits. 0 when the platform remits it. */
    vendorCollectedTaxCents: Cents,
    /** Item tax the platform remits. 0 when the vendor does. */
    platformRemittedItemsTaxCents: Cents,
    commissionBps: Bps,
    commissionCents: Cents,
    serviceFeeCents: Cents,
    feesTaxCents: Cents,
    /** The fee the customer saw and pays. */
    deliveryFeeShownCents: Cents,
    /** The fee the courier actually charged, from `delivery.book`. Absent for pickup and trades. */
    deliveryBookedFeeCents: Cents.optional(),
    deliveryProvider: text(40).optional(),
  })
  .meta({ id: "CaptureSplits" });

const LedgerEntry = z.object({
  transactionId: Uuid,
  kind: text(40),
  account: text(120),
  amountCents: SignedCents,
  refType: text(40).optional(),
  refId: Uuid.optional(),
  createdAt: IsoUtc,
});

const StatementLine = z.object({
  period: Period,
  salesCents: Cents,
  commissionCents: Cents,
  refundsCents: Cents,
  taxCollectedCents: Cents,
  paidCents: Cents,
  status: z.enum(["pending", "held", "paid", "failed"]),
});

export const walletPaymentsMethods = defineMethods("wallet-payments-service", {
  getBalance: {
    kind: "read",
    callers: [
      "agent-orchestrator",
      "mcp-connector-service",
      "order-booking-service",
      "user-service",
      "admin-service",
    ],
    input: z.strictObject({ userId: Uuid }),
    /** `availableCents` leaves out money that is held or reserved for a chargeback. */
    output: z.object({ balanceCents: Cents, availableCents: Cents }),
    errors: ["NOT_FOUND"],
    shape: "mixed",
  },

  createTopUpLink: {
    kind: "write",
    callers: ["agent-orchestrator", "mcp-connector-service"],
    // The top-up page calls the same method: api-gateway resolves the page's link token through
    // auth-security (purpose `topup`) and supplies the user. The wallet never sees the token.
    web: viaLink(["topup"], { supplied: ["userId"] }),
    input: z.strictObject({
      userId: Uuid,
      amountCents: PositiveCents,
      idempotencyKey: IdempotencyKey,
    }),
    output: z.object({ url: HttpsUrl, expiresAt: IsoUtc }),
    errors: ["LIMIT_EXCEEDED", "ACCOUNT_FROZEN", "USER_NOT_VERIFIED"],
    shape: "mixed",
    note: "One name, two destinations: from the agent the URL is the secure top-up page; from that page it is Stripe Checkout. Confirm at the wallet step.",
  },

  hold: {
    kind: "write",
    callers: ["order-booking-service"],
    input: z.strictObject({
      userId: Uuid,
      refType: RefType,
      refId: Uuid,
      amountCents: PositiveCents,
      approvalId: ApprovalId,
      idempotencyKey: IdempotencyKey,
    }),
    output: z.object({ holdId: Uuid }),
    errors: ["APPROVAL_INVALID", "INSUFFICIENT_FUNDS", "LIMIT_EXCEEDED", "ACCOUNT_FROZEN"],
    sensitive: ["approvalId"],
    shape: "documented",
  },

  capture: {
    kind: "write",
    callers: ["order-booking-service"],
    input: z.strictObject({ holdId: Uuid, splits: CaptureSplits, idempotencyKey: IdempotencyKey }),
    output: z.object({ holdId: Uuid, capturedCents: Cents }),
    errors: ["NOT_FOUND", "CONFLICT", "VALIDATION_FAILED"],
    shape: "mixed",
    note: "`capture(holdId, splits)` is documented; the fields of `splits` are designed from §3 and §6, and idempotencyKey is added by the convention for writes.",
  },

  release: {
    kind: "write",
    callers: ["order-booking-service"],
    /** Without `amountCents` the whole hold goes back to the wallet. */
    input: z.strictObject({
      holdId: Uuid,
      amountCents: PositiveCents.optional(),
      idempotencyKey: IdempotencyKey,
    }),
    output: z.object({ holdId: Uuid, releasedCents: Cents }),
    errors: ["NOT_FOUND", "CONFLICT"],
    shape: "mixed",
    note: "`amountCents` is designed, for a cancellation that keeps part of the hold (§12).",
  },

  createPaymentLink: {
    kind: "write",
    callers: ["order-booking-service"],
    input: z.strictObject({
      userId: Uuid,
      refType: RefType,
      refId: Uuid,
      amountCents: PositiveCents,
      idempotencyKey: IdempotencyKey,
    }),
    output: z.object({ url: HttpsUrl, expiresAt: IsoUtc }),
    errors: ["LIMIT_EXCEEDED", "NOT_FOUND"],
    shape: "mixed",
  },

  refund: {
    kind: "write",
    callers: ["order-booking-service", "admin-service"],
    input: z
      .strictObject({
        refType: RefType,
        refId: Uuid,
        amountCents: PositiveCents,
        reasonKind: RefundReasonKind,
        reason: text(300),
        /** The order line, when the refund is for one item (idempotent per ref, reason and item). */
        itemId: Uuid.optional(),
        /** Staff approval ids: required when a person decided the refund (§20). */
        approvalIds: z.array(ApprovalId).min(1).max(2).optional(),
        idempotencyKey: IdempotencyKey,
      })
      .refine(
        (input) =>
          !(PERSON_DECIDED_REFUNDS as readonly string[]).includes(input.reasonKind) ||
          input.approvalIds !== undefined,
        { message: "A refund decided by a person needs staff approval ids", path: ["approvalIds"] },
      ),
    output: z.object({ refundId: Uuid, refundedCents: Cents, destination: RefundDestination }),
    errors: ["REFUND_EXCEEDS_PAID", "STAFF_APPROVAL_REQUIRED", "APPROVAL_INVALID", "NOT_FOUND"],
    sensitive: ["approvalIds"],
    shape: "mixed",
  },

  getLedger: {
    kind: "read",
    callers: ["admin-service"],
    input: z.strictObject({
      filter: z.strictObject({
        userId: Uuid.optional(),
        vendorId: Uuid.optional(),
        refType: RefType.optional(),
        refId: Uuid.optional(),
        period: Period.optional(),
      }),
      page: PageRequest.prefault({}),
    }),
    output: page(LedgerEntry),
    errors: ["VALIDATION_FAILED"],
    shape: "designed",
  },

  runPayouts: {
    kind: "write",
    callers: ["admin-service"],
    input: z.strictObject({ period: Period, idempotencyKey: IdempotencyKey }),
    /** Payouts run in a Workflow; this only starts it. */
    output: z.object({ workflowId: text(100) }),
    errors: ["CONFLICT"],
    shape: "mixed",
  },

  createConnectOnboardingLink: {
    kind: "write",
    callers: [],
    // The wallet verifies the session itself and requires the owner role with 2FA: this method
    // decides where payouts go.
    web: viaVendorSession(["owner"], { supplied: ["vendorJwt"], rateLimit: "strict" }),
    input: z.strictObject({ vendorJwt: SessionJwt, idempotencyKey: IdempotencyKey }),
    output: z.object({ url: HttpsUrl, expiresAt: IsoUtc }),
    errors: ["SESSION_INVALID", "TWO_FACTOR_REQUIRED", "FORBIDDEN"],
    sensitive: ["vendorJwt"],
    shape: "mixed",
  },

  closeWallet: {
    kind: "write",
    callers: ["user-service", "admin-service"],
    input: z.strictObject({
      userId: Uuid,
      /** The owner's own request (a `privacy` link token) or a staff decision (approval ids). */
      proof: z.union([
        z.strictObject({ kind: z.literal("link"), linkToken: LinkToken }),
        z.strictObject({
          kind: z.literal("staff"),
          approvalIds: z.array(ApprovalId).min(1).max(2),
        }),
      ]),
      idempotencyKey: IdempotencyKey,
    }),
    /** `remainderCents` could not go back to a card and becomes a `wallet_close_remainder` review item. */
    output: z.object({ refundedCents: Cents, remainderCents: Cents }),
    errors: ["OPEN_HOLDS", "APPROVAL_INVALID", "LINK_INVALID", "LINK_EXPIRED", "NOT_FOUND"],
    sensitive: ["proof"],
    shape: "documented",
    note: 'Open question: the link-token proof conflicts with "the wallet never sees link tokens" (decision 5). Kept as documented until you decide.',
  },

  getVendorStatement: {
    kind: "read",
    callers: [],
    web: viaVendorSession(["owner"], { supplied: ["vendorJwt"] }),
    input: z.strictObject({
      vendorJwt: SessionJwt,
      period: Period,
      format: z.enum(["json", "csv"]),
    }),
    output: z.union([
      z.object({
        format: z.literal("json"),
        lines: z.array(StatementLine).max(100),
        totalPaidCents: Cents,
      }),
      z.object({ format: z.literal("csv"), filename: text(120), csv: z.string().max(2_000_000) }),
    ]),
    errors: ["SESSION_INVALID", "TWO_FACTOR_REQUIRED", "FORBIDDEN"],
    sensitive: ["vendorJwt"],
    shape: "mixed",
  },

  getCheckoutUrl: {
    kind: "write",
    idempotency: "token",
    callers: [],
    web: viaLink(["pay_link", "topup"], { supplied: ["linkToken"] }),
    /** Creates a new Checkout session when the old one has expired. */
    input: z.strictObject({ linkToken: LinkToken }),
    output: z.object({ url: HttpsUrl, expiresAt: IsoUtc }),
    errors: ["LINK_INVALID", "LINK_EXPIRED", "LINK_USED"],
    sensitive: ["linkToken"],
    shape: "documented",
    note: 'Open question: takes a link token, which conflicts with "the wallet never sees link tokens" (decision 5). Kept as documented until you decide.',
  },

  getChargebackCase: {
    kind: "read",
    callers: ["admin-service"],
    input: z.strictObject({ caseId: Uuid }),
    output: z.object({
      caseId: Uuid,
      userId: Uuid,
      refType: z.enum(["order", "booking", "topup"]),
      refId: Uuid,
      amountCents: Cents,
      reservedCents: Cents,
      status: z.enum(["open", "evidence_submitted", "won", "lost"]),
      evidenceDueAt: IsoUtc,
      openedAt: IsoUtc,
    }),
    errors: ["NOT_FOUND"],
    shape: "designed",
  },

  submitChargebackEvidence: {
    kind: "write",
    callers: ["admin-service"],
    input: z.strictObject({
      caseId: Uuid,
      /** Keys of the evidence files in the private R2 bucket (§21). */
      evidenceKeys: z.array(text(300)).min(1).max(20),
      approvalIds: z.array(ApprovalId).min(1).max(2),
      idempotencyKey: IdempotencyKey,
    }),
    output: Ack,
    errors: ["NOT_FOUND", "APPROVAL_INVALID", "STAFF_APPROVAL_REQUIRED", "CONFLICT"],
    sensitive: ["approvalIds"],
    shape: "mixed",
  },
});
