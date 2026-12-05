import { z } from "zod";

import { RefType, VendorActor } from "../common/domain";
import {
  Ack,
  ApprovalId,
  Bps,
  Cents,
  HttpsUrl,
  IdempotencyKey,
  IsoUtc,
  page,
  PageRequest,
  Period,
  PositiveCents,
  SignedCents,
  SummaryHash,
  text,
  Uuid,
} from "../common/primitives";
import { defineMethods, VendorPageRequest, viaLink, viaVendorSession } from "./define";

/**
 * A Stripe PaymentIntent's client secret (`pi_…_secret_…`), handed only to the holder of a
 * `pay_link` link so Stripe's Payment Element can confirm that one payment (D-152). Never logged,
 * stored or put in a URL.
 */
export const PaymentClientSecret = z
  .string()
  .max(200)
  .regex(/^pi_.+_secret_.+$/)
  .meta({ id: "PaymentClientSecret" });

/**
 * wallet-payments-service: the only service that moves money (docs/ALGORITHMS.md §3, §6, §12, §13,
 * §20, §21). `callers` is the allowed-caller table of services/wallet-payments-service/CLAUDE.md,
 * and `WALLET_ENTRYPOINTS` below groups the methods into named entrypoints (docs/AUTH.md §6).
 * It never takes a link token: api-gateway resolves the link and passes the verified user (D-021).
 */

/** Why money goes back (§20, D-022, D-026). */
export const RefundReasonKind = z
  .enum([
    "customer_cancelled",
    "vendor_declined",
    "auto_cancelled",
    "delivery_failed",
    "substitution_refused",
    "item_issue",
    "over_cap_cancel",
    "over_cap_pickup",
    "dispute_outcome",
    "goodwill",
    "other",
  ])
  .meta({ id: "RefundReasonKind" });

/**
 * System refunds: decided by policy, sent by order-booking, no staff approval (D-026). `item_issue`
 * is "missing or wrong items reported with a photo" and must carry that photo. The two `over_cap_*`
 * reasons are the customer's choice when the courier costs more than the cap (D-022).
 */
export const SYSTEM_REFUNDS = [
  "customer_cancelled",
  "vendor_declined",
  "auto_cancelled",
  "delivery_failed",
  "substitution_refused",
  "item_issue",
  "over_cap_cancel",
  "over_cap_pickup",
] as const;

/**
 * Refunds a person decided: always with staff approval ids. One approver up to
 * `refundTwoPersonThresholdCents`, two above it, and a second approver once a staff member passes
 * `refundStaffDailyCapCents` in 24 hours (D-026; auth-security counts this when it redeems them).
 */
export const PERSON_DECIDED_REFUNDS = ["dispute_outcome", "goodwill", "other"] as const;

/** Which part of an order a hold or payment link pays for: the order, or the extra courier cost the customer agreed to (D-022). */
export const PaymentPart = z.enum(["order", "delivery_extra"]).meta({ id: "PaymentPart" });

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
      /** Absent means "order". A second hold for the agreed extra courier cost uses "delivery_extra" (D-022). */
      part: PaymentPart.optional(),
      /**
       * The saved card the customer chose on the payment page, for this order only (D-089; the
       * Vault's id, never Stripe's). Absent: the default card. Additive, step 12.
       */
      savedCardId: Uuid.optional(),
      /**
       * Dovo Points the customer chose to use, already taken off `amountCents` (the card amount):
       * at most 3 (D-089 item 5). Absent means 0. Additive, step 12.
       */
      pointsUsed: z.int().min(0).max(3).optional(),
      idempotencyKey: IdempotencyKey,
    }),
    output: z.object({ holdId: Uuid }),
    errors: ["APPROVAL_INVALID", "INSUFFICIENT_FUNDS", "LIMIT_EXCEEDED", "ACCOUNT_FROZEN"],
    sensitive: ["approvalId"],
    shape: "documented",
    note: "Documented shape kept; `part` is an optional, additive field for the extra courier cost the customer agrees to pay (D-022, approved 2026-11-30). The idempotency key and the ledger's unique key both include `part`, so the extra can never collide with the order's own hold. `savedCardId` and `pointsUsed` are optional, additive fields for the Vault and Dovo Points (D-089, step 12).",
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
    input: z
      .strictObject({
        userId: Uuid,
        refType: RefType,
        refId: Uuid,
        amountCents: PositiveCents,
        part: PaymentPart.optional(),
        /** The summary the customer said YES to, bound into the `pay_link` secure link (D-152, §8). */
        summaryHash: SummaryHash.optional(),
        /** Bookings only: when the booked slot ends, for the 5-day rule (D-152). Left out for orders. */
        slotEndsAt: IsoUtc.optional(),
        idempotencyKey: IdempotencyKey,
      })
      .refine((input) => input.refType === "booking" || input.slotEndsAt === undefined, {
        message: "Only a booking carries slotEndsAt",
        path: ["slotEndsAt"],
      }),
    // With PAY_LINK_MODE=embedded the URL is a Hey Dovo `pay_link` secure link (it carries a link
    // token), never a Stripe URL; in checkout mode it is still Stripe Checkout's (D-152).
    output: z.object({ url: HttpsUrl, expiresAt: IsoUtc }),
    // LINK_EXPIRED (terminal for that key, D-152 amended 2026-12-05): the `pay_link` link was used,
    // voided or expired at auth-security, so it cannot be minted again. A new key opens a new link
    // once the old one is closed in the wallet (at most its 30 minutes; a reuse of it answers the same).
    errors: ["LIMIT_EXCEEDED", "NOT_FOUND", "LINK_EXPIRED"],
    sensitiveOutput: ["url"],
    shape: "mixed",
    note: "D-152: with PAY_LINK_MODE=embedded the URL is our `pay_link` link (PaymentIntent, manual capture), texted by our code; in checkout mode (the default) it is still Stripe Checkout's; `summaryHash` is optional while order-booking does not pass it yet. `slotEndsAt` (bookings only, the booked slot's end; refused on an order; optional while order-booking does not pass it yet): a booking whose slot ends more than 5 days after payment is charged at once, otherwise the link payment is an authorisation captured at fulfilment (D-152, amended 2026-12-05).",
  },

  refund: {
    kind: "write",
    // OrderBookingApi accepts the system reasons and dispute_outcome; AdminApi accepts goodwill and
    // other. Each entrypoint refuses the other's reasons (WALLET_ENTRYPOINTS).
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
        /** Photos of the problem, required for `item_issue` (keys in the private bucket). */
        evidenceKeys: z.array(text(300)).min(1).max(10).optional(),
        /** Staff approval ids: required when a person decided the refund (§20, D-026). */
        approvalIds: z.array(ApprovalId).min(1).max(2).optional(),
        idempotencyKey: IdempotencyKey,
      })
      .refine(
        (input) =>
          !(PERSON_DECIDED_REFUNDS as readonly string[]).includes(input.reasonKind) ||
          input.approvalIds !== undefined,
        { message: "A refund decided by a person needs staff approval ids", path: ["approvalIds"] },
      )
      .refine(
        (input) =>
          input.reasonKind !== "item_issue" ||
          (input.evidenceKeys !== undefined && input.itemId !== undefined),
        {
          message: "A missing or wrong item refund needs the item and a photo",
          path: ["evidenceKeys"],
        },
      )
      .refine(
        (input) =>
          !(SYSTEM_REFUNDS as readonly string[]).includes(input.reasonKind) ||
          input.approvalIds === undefined,
        { message: "A system refund carries no staff approvals", path: ["approvalIds"] },
      ),
    output: z.object({ refundId: Uuid, refundedCents: Cents, destination: RefundDestination }),
    errors: [
      "REFUND_EXCEEDS_PAID",
      "STAFF_APPROVAL_REQUIRED",
      "APPROVAL_INVALID",
      "REVIEW_REQUIRED",
      "NOT_FOUND",
    ],
    sensitive: ["approvalIds"],
    shape: "mixed",
    note: "Photo refunds (`item_issue`) are automatic up to `photoRefunds` per customer in a rolling window (default 2 refunds and $75 in 30 days, counting this one). Above it nothing moves: REVIEW_REQUIRED, the wallet publishes `refund.review_required` and staff decide; never an automatic denial (D-038).",
  },

  compensateVendor: {
    kind: "write",
    callers: ["order-booking-service"],
    /**
     * The customer cancelled an over-cap delivery and got everything back; the platform still pays
     * the vendor for the prepared items (D-022). Posted refund_expense → vendor_payable, bounded by
     * the order's items subtotal.
     */
    input: z.strictObject({
      refType: RefType,
      refId: Uuid,
      vendorId: Uuid,
      amountCents: PositiveCents,
      reasonKind: z.literal("over_cap_cancel"),
      idempotencyKey: IdempotencyKey,
    }),
    output: z.object({ compensationId: Uuid, amountCents: Cents }),
    errors: ["REFUND_EXCEEDS_PAID", "NOT_FOUND", "CONFLICT"],
    shape: "designed",
    note: "The amount is the items subtotal minus the normal commission (2026-11-30). Tax treatment [CONFIRM with the accountant]; until then no customer tax, since the customer got a full refund. Also used when nobody answers and the rise is above deliveryAbsorbMaxCents.",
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
    // No token exception any more (answer 3, 2026-11-30): api-gateway's verified actor, owner only,
    // AAL2 and a 2FA within the last 10 minutes, checked by the gateway and again here from
    // `twoFactorAt`. Part of onboarding, so it works before approval. A change to the payout
    // account also emails the owner (payout_account.changed).
    web: viaVendorSession(["owner"], {
      supplied: ["actor", "twoFactorAt"],
      rateLimit: "strict",
      vendorStatus: "any",
      freshTwoFactor: true,
    }),
    input: z.strictObject({
      actor: VendorActor,
      /** When the session last passed 2FA (from auth-security's session check, never the browser). */
      twoFactorAt: IsoUtc,
      idempotencyKey: IdempotencyKey,
    }),
    output: z.object({ url: HttpsUrl, expiresAt: IsoUtc }),
    errors: ["FORBIDDEN", "TWO_FACTOR_REQUIRED"],
    shape: "mixed",
  },

  closeWallet: {
    kind: "write",
    callers: ["user-service", "admin-service"],
    // The owner's own request from the privacy page: api-gateway calls it only when the page's link
    // was confirmed with an OTP (D-021, AUTH.md §2), and supplies the verified user.
    web: viaLink(["privacy"], { stepUp: "otp", supplied: ["userId"] }),
    input: z.strictObject({
      userId: Uuid,
      /** A staff decision: one or two staff approvals for `close_wallet` (from admin-service, or passed on by user-service for a staff account closing). */
      approvalIds: z.array(ApprovalId).min(1).max(2).optional(),
      idempotencyKey: IdempotencyKey,
    }),
    /** Money goes back only to the original top-up charges; `remainderCents` becomes a `wallet_close_remainder` review item. */
    output: z.object({ refundedCents: Cents, remainderCents: Cents }),
    errors: [
      "OPEN_HOLDS",
      "APPROVAL_INVALID",
      "STAFF_APPROVAL_REQUIRED",
      "OTP_REQUIRED",
      "NOT_FOUND",
    ],
    sensitive: ["approvalIds"],
    shape: "mixed",
    note: "The owner's own closing (the privacy page, or user-service closing the account): the wallet first confirms the OTP step with auth-security.verifyStepUp(userId, close_wallet), else OTP_REQUIRED; it never sees a link token (D-038). A staff closing needs no step-up: the redeemed approvals are its proof, whether admin-service calls directly or user-service passes the approvals on for a staff account closing.",
  },

  getVendorStatement: {
    kind: "read",
    callers: [],
    // Owner and manager read earnings (AUTH.md §7); the scope comes from the verified actor.
    web: viaVendorSession(["owner", "manager"], {
      supplied: ["actor"],
      vendorStatus: "approved_or_inactive",
    }),
    input: z.strictObject({ actor: VendorActor, period: Period, format: z.enum(["json", "csv"]) }),
    output: z.union([
      z.object({
        format: z.literal("json"),
        lines: z.array(StatementLine).max(100),
        totalPaidCents: Cents,
      }),
      z.object({ format: z.literal("csv"), filename: text(120), csv: z.string().max(2_000_000) }),
    ]),
    errors: ["FORBIDDEN"],
    shape: "mixed",
  },

  getCheckoutUrl: {
    kind: "write",
    callers: [],
    // The pay page: api-gateway resolves the `pay_link` token and supplies the user and the ref bound
    // to it. The wallet checks that the payment belongs to that user (D-021). A new Checkout session
    // is created when the old one expired.
    web: viaLink(["pay_link"], { supplied: ["userId", "refType", "refId"] }),
    input: z.strictObject({
      userId: Uuid,
      refType: RefType,
      refId: Uuid,
      idempotencyKey: IdempotencyKey,
    }),
    output: z.object({ url: HttpsUrl, expiresAt: IsoUtc }),
    errors: ["NOT_FOUND", "FORBIDDEN", "CONFLICT"],
    shape: "mixed",
    deprecated: { since: "2026-12-05", use: "getPaymentSession" },
    note: "D-152: kept only for pay links opened in Checkout mode (PAY_LINK_MODE=checkout) until none is open; the page tries getPaymentSession first and falls back to this on NOT_FOUND. The top-up page does not use this: it calls createTopUpLink, which returns the Checkout URL.",
  },

  getPaymentSession: {
    kind: "read",
    callers: [],
    // The embedded pay page (D-152): api-gateway resolves the `pay_link` token and supplies the user
    // and the ref bound to it; Turnstile and the strict limit as on every pay route. The wallet reads
    // the PaymentIntent's client secret from Stripe on every call and never stores or logs it.
    web: viaLink(["pay_link"], { supplied: ["userId", "refType", "refId"] }),
    input: z.strictObject({ userId: Uuid, refType: RefType, refId: Uuid }),
    output: z.object({
      clientSecret: PaymentClientSecret,
      amountCents: PositiveCents,
      expiresAt: IsoUtc,
    }),
    errors: ["NOT_FOUND", "FORBIDDEN", "CONFLICT", "LINK_EXPIRED"],
    sensitiveOutput: ["clientSecret"],
    shape: "designed",
    note: "D-152. CONFLICT: already paid (authorised or captured); LINK_EXPIRED: past the link's 30 minutes, ask Dovo for a new link; NOT_FOUND: no embedded-mode link for this ref (the page falls back to getCheckoutUrl). The ref has no `part`: the wallet answers for the open link bound to that ref (the order's own or its `delivery_extra`), and session 2 must keep one open link per ref or bind the part into the link. The browser confirms with Stripe's Payment Element; only the webhook confirms the order.",
  },

  listVendorPayouts: {
    kind: "read",
    callers: [],
    web: viaVendorSession(["owner", "manager"], {
      supplied: ["actor"],
      vendorStatus: "approved_or_inactive",
    }),
    input: z.strictObject({
      actor: VendorActor,
      status: z
        .array(z.enum(["pending", "sent", "failed"]))
        .min(1)
        .max(3)
        .optional(),
      period: Period.optional(),
      page: VendorPageRequest.prefault({}),
    }),
    output: page(
      z.object({
        payoutId: Uuid,
        period: Period,
        amountCents: Cents,
        status: z.enum(["pending", "sent", "failed"]),
        sentAt: IsoUtc.optional(),
      }),
    ),
    errors: ["FORBIDDEN"],
    shape: "designed",
  },

  getVendorEarnings: {
    kind: "read",
    callers: [],
    web: viaVendorSession(["owner", "manager"], {
      supplied: ["actor"],
      vendorStatus: "approved_or_inactive",
    }),
    input: z.strictObject({ actor: VendorActor, period: Period }),
    /** The Earnings page: what was sold, kept, refunded and paid, and what is still held. */
    output: z.object({
      period: Period,
      salesCents: Cents,
      commissionCents: Cents,
      refundsCents: Cents,
      taxCollectedCents: Cents,
      paidCents: Cents,
      heldCents: Cents,
      inDisputeCents: Cents,
      nextPayout: z.object({ amountCents: Cents, expectedOn: z.iso.date() }).optional(),
    }),
    errors: ["FORBIDDEN"],
    shape: "designed",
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

/**
 * The wallet's named entrypoints (docs/AUTH.md §6): who binds each, and the only methods on it.
 * No entrypoint that agent-orchestrator or mcp-connector binds holds a method that moves money.
 * Each is built by composition, never by extending a class that holds other callers' methods.
 */
export const WALLET_ENTRYPOINTS = {
  OrderBookingApi: {
    boundBy: ["order-booking-service"],
    methods: [
      "hold",
      "capture",
      "release",
      "createPaymentLink",
      "refund",
      "compensateVendor",
      "getBalance",
    ],
  },
  AdminApi: {
    boundBy: ["admin-service"],
    methods: [
      "getLedger",
      "runPayouts",
      "refund",
      "closeWallet",
      "getChargebackCase",
      "submitChargebackEvidence",
      "getBalance",
    ],
  },
  // The top-up page reaches createTopUpLink through SecurePagesApi, so api-gateway cannot read balances.
  AgentReadApi: {
    boundBy: ["agent-orchestrator", "mcp-connector-service"],
    methods: ["getBalance", "createTopUpLink"],
  },
  UserServiceApi: { boundBy: ["user-service"], methods: ["getBalance", "closeWallet"] },
  SecurePagesApi: {
    boundBy: ["api-gateway"],
    methods: ["createTopUpLink", "getCheckoutUrl", "getPaymentSession", "closeWallet"],
  },
  VendorPortalApi: {
    boundBy: ["api-gateway"],
    methods: [
      "getVendorStatement",
      "listVendorPayouts",
      "getVendorEarnings",
      "createConnectOnboardingLink",
    ],
  },
} as const satisfies Record<
  string,
  { boundBy: readonly string[]; methods: readonly (keyof typeof walletPaymentsMethods)[] }
>;

/** Methods that move or commit money. None may sit on an entrypoint the agent or the MCP connector binds. */
export const WALLET_MONEY_METHODS = [
  "hold",
  "capture",
  "release",
  "createPaymentLink",
  "refund",
  "compensateVendor",
  "runPayouts",
  "closeWallet",
  "submitChargebackEvidence",
] as const;
