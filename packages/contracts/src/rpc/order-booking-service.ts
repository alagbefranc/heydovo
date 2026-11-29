import { z } from "zod";

import {
  BookingStatus,
  Fulfilment,
  ItemRequest,
  OrderLine,
  OrderStatus,
  PaymentPlan,
  RefType,
  Totals,
  VendorActor,
} from "../common/domain";
import {
  Ack,
  ApprovalId,
  Cents,
  HttpsUrl,
  IdempotencyKey,
  IsoUtc,
  OrderRef,
  PickupCode,
  PositiveCents,
  SummaryHash,
  text,
  Uuid,
} from "../common/primitives";
import { defineMethods, viaLink, viaVendorSession } from "./define";

/**
 * order-booking-service: every order and booking from draft to completion (docs/ALGORITHMS.md
 * §3–5, §12, §17, §19). It never moves money itself; it calls the wallet.
 *
 * Vendor actions end in the same method whichever door they came through (dashboard, typed text,
 * button): each takes `actor { kind, staffId, via }`. From the dashboard, api-gateway builds the
 * actor from the verified session with `via: "portal"`; a browser can never send it.
 */

/** Who cancelled (§12). */
export const CancelledBy = z
  .enum(["user", "vendor", "staff", "system"])
  .meta({ id: "CancelledBy" });

/** The short list a vendor picks from when declining (§17). */
export const DeclineReason = z
  .enum(["out_of_stock", "too_busy", "closing_soon", "other"])
  .meta({ id: "DeclineReason" });

/** What staff decide when the courier costs more than the cap allows (§19). */
export const OverCapDecision = z
  .enum(["approve", "self_delivery", "offer_pickup"])
  .meta({ id: "OverCapDecision" });

/** A product draft with its summary: what the agent shows before asking for YES (§4). */
export const OrderDraft = z
  .object({
    draftId: Uuid,
    ref: OrderRef,
    status: OrderStatus,
    vendorId: Uuid,
    vendorName: text(120),
    fulfilment: Fulfilment,
    lines: z.array(OrderLine).min(1).max(50),
    totals: Totals,
    paymentPlan: PaymentPlan,
    summaryHash: SummaryHash,
    /** After this the summary must be shown again (30 minutes by default). */
    summaryExpiresAt: IsoUtc,
    etaAt: IsoUtc.optional(),
  })
  .meta({ id: "OrderDraft" });

/** A trade booking draft with its summary. The call-out fee is what is held at booking (§3). */
export const BookingDraft = z
  .object({
    draftId: Uuid,
    ref: OrderRef,
    status: BookingStatus,
    vendorId: Uuid,
    vendorName: text(120),
    serviceName: text(120),
    slotStart: IsoUtc,
    slotEnd: IsoUtc,
    emergency: z.boolean(),
    calloutFeeCents: Cents,
    totals: Totals,
    paymentPlan: PaymentPlan,
    summaryHash: SummaryHash,
    summaryExpiresAt: IsoUtc,
  })
  .meta({ id: "BookingDraft" });

/** What the agent needs after a YES: where the PIN and payment links are. */
const AwaitingPayment = z.object({
  status: z.literal("AWAITING_PAYMENT"),
  paymentPlan: PaymentPlan,
  /** Present when part or all is paid from the wallet. */
  pinLinkUrl: HttpsUrl.optional(),
  /** Present when part or all is paid by card. */
  payLinkUrl: HttpsUrl.optional(),
  expiresAt: IsoUtc,
});

const confirmErrors = [
  "SUMMARY_CHANGED",
  "OUT_OF_STOCK",
  "VENDOR_CLOSED",
  "QUOTE_EXPIRED",
  "PIN_LOCKED",
  "PIN_RESET_REQUIRED",
  "ACCOUNT_FROZEN",
  "INVALID_TRANSITION",
  "NOT_FOUND",
] as const;

/** The answer to a vendor action: the ref and the state it is in now. */
const VendorActionResult = z.object({
  ref: OrderRef,
  status: z.union([OrderStatus, BookingStatus]),
});

/** Any staff member of the order's location may act; the service checks the location itself. */
const vendorDoor = viaVendorSession(["owner", "manager", "staff"], { supplied: ["actor"] });
const vendorErrors = ["INVALID_TRANSITION", "NOT_FOUND", "FORBIDDEN"] as const;

export const orderBookingMethods = defineMethods("order-booking-service", {
  createDraft: {
    kind: "write",
    callers: ["agent-orchestrator", "mcp-connector-service"],
    input: z
      .strictObject({
        userId: Uuid,
        vendorId: Uuid,
        /** Which of the vendor's locations. Designed: the summary hash includes it (§4). */
        locationId: Uuid.optional(),
        items: z.array(ItemRequest).min(1).max(50),
        fulfilment: Fulfilment,
        addressId: Uuid.optional(),
        deliveryQuoteId: Uuid.optional(),
        idempotencyKey: IdempotencyKey,
      })
      .refine(
        (input) =>
          input.fulfilment !== "delivery" ||
          (input.addressId !== undefined && input.deliveryQuoteId !== undefined),
        { message: "A delivery draft needs addressId and deliveryQuoteId", path: ["fulfilment"] },
      ),
    output: OrderDraft,
    errors: [
      "OUT_OF_STOCK",
      "VENDOR_CLOSED",
      "NOT_SERVED",
      "QUOTE_EXPIRED",
      "RESTRICTED_ITEM",
      "USER_NOT_VERIFIED",
    ],
    shape: "mixed",
  },

  updateDraft: {
    kind: "write",
    callers: ["agent-orchestrator", "mcp-connector-service"],
    input: z.strictObject({
      draftId: Uuid,
      items: z.array(ItemRequest).min(1).max(50).optional(),
      addressId: Uuid.optional(),
      deliveryQuoteId: Uuid.optional(),
      idempotencyKey: IdempotencyKey,
    }),
    output: OrderDraft,
    errors: [
      "OUT_OF_STOCK",
      "VENDOR_CLOSED",
      "NOT_SERVED",
      "QUOTE_EXPIRED",
      "INVALID_TRANSITION",
      "NOT_FOUND",
    ],
    shape: "designed",
  },

  requestConfirmation: {
    kind: "write",
    callers: ["agent-orchestrator", "mcp-connector-service"],
    /** Exactly as documented (§4), plus the idempotency key every write carries. */
    input: z.strictObject({
      draftId: Uuid,
      summaryHash: SummaryHash,
      idempotencyKey: IdempotencyKey,
    }),
    output: AwaitingPayment,
    errors: confirmErrors,
    sensitiveOutput: ["pinLinkUrl", "payLinkUrl"],
    shape: "documented",
  },

  createBookingDraft: {
    kind: "write",
    callers: ["agent-orchestrator", "mcp-connector-service"],
    input: z.strictObject({
      userId: Uuid,
      vendorId: Uuid,
      serviceId: Uuid,
      /** The accepted quote, when the job was quoted first. */
      quoteId: Uuid.optional(),
      slotStart: IsoUtc,
      slotEnd: IsoUtc,
      emergency: z.boolean(),
      addressId: Uuid,
      notes: text(500).optional(),
      /** Keys of the repair photos in the private bucket. */
      photoKeys: z.array(text(300)).max(10).optional(),
      idempotencyKey: IdempotencyKey,
    }),
    output: BookingDraft,
    errors: ["SLOT_TAKEN", "VENDOR_CLOSED", "NOT_SERVED", "QUOTE_EXPIRED", "USER_NOT_VERIFIED"],
    shape: "designed",
  },

  requestBookingConfirmation: {
    kind: "write",
    callers: ["agent-orchestrator", "mcp-connector-service"],
    input: z.strictObject({
      draftId: Uuid,
      summaryHash: SummaryHash,
      idempotencyKey: IdempotencyKey,
    }),
    output: AwaitingPayment,
    errors: [...confirmErrors, "SLOT_TAKEN"],
    sensitiveOutput: ["pinLinkUrl", "payLinkUrl"],
    shape: "documented",
  },

  getStatus: {
    kind: "read",
    callers: ["agent-orchestrator", "mcp-connector-service", "admin-service"],
    // The tracking, approve and pay pages show it. The gateway takes the ref from the link.
    web: viaLink(["track", "pin_approve", "pay_link"], {
      supplied: ["refId", "ref", "userId"],
      rateLimit: "standard",
    }),
    /**
     * By id, or by the ref a person typed ("D4821") together with whose order it must be. With
     * `userId` the answer is NOT_FOUND unless the order is that user's, which is how the agent's
     * "own orders only" guard is kept.
     */
    input: z
      .strictObject({ refId: Uuid.optional(), ref: OrderRef.optional(), userId: Uuid.optional() })
      .refine((input) => (input.refId === undefined) !== (input.ref === undefined), {
        message: "Give exactly one of refId or ref",
        path: ["refId"],
      })
      .refine((input) => input.ref === undefined || input.userId !== undefined, {
        message: "A lookup by ref needs userId",
        path: ["userId"],
      }),
    /** Never the pickup code, nor anything else that would let someone collect the order (§16). */
    output: z.object({
      refType: RefType,
      refId: Uuid,
      ref: OrderRef,
      status: z.union([OrderStatus, BookingStatus]),
      vendorName: text(120),
      fulfilment: Fulfilment.optional(),
      lines: z.array(OrderLine).max(50).optional(),
      totals: Totals.optional(),
      etaAt: IsoUtc.optional(),
      courierTrackingUrl: HttpsUrl.optional(),
      timeline: z
        .array(z.object({ status: z.union([OrderStatus, BookingStatus]), at: IsoUtc }))
        .max(40),
    }),
    errors: ["NOT_FOUND"],
    shape: "mixed",
    note: '`getStatus(refId)` is documented. The lookup by typed ref plus `userId` is designed: the agent\'s tools name orders by ref, and "own orders only" needs the owner checked by the service.',
  },

  cancel: {
    kind: "write",
    callers: ["agent-orchestrator", "mcp-connector-service", "admin-service"],
    input: z.strictObject({
      refId: Uuid,
      by: CancelledBy,
      reason: text(300),
      /**
       * false: only work out the refund, so it can be shown first. true: cancel. Designed: the
       * `cancel` tool must show the refund amount before the customer confirms.
       */
      confirm: z.boolean(),
      idempotencyKey: IdempotencyKey,
    }),
    /** `keptCents` is what the customer does not get back (§12). */
    output: z.object({ cancelled: z.boolean(), refundCents: Cents, keptCents: Cents }),
    errors: ["INVALID_TRANSITION", "NOT_FOUND"],
    shape: "mixed",
  },

  switchFulfilment: {
    kind: "write",
    callers: ["agent-orchestrator", "mcp-connector-service"],
    input: z
      .strictObject({
        draftId: Uuid,
        fulfilment: Fulfilment,
        addressId: Uuid.optional(),
        deliveryQuoteId: Uuid.optional(),
        idempotencyKey: IdempotencyKey,
      })
      .refine(
        (input) =>
          input.fulfilment !== "delivery" ||
          (input.addressId !== undefined && input.deliveryQuoteId !== undefined),
        {
          message: "Switching to delivery needs addressId and deliveryQuoteId",
          path: ["fulfilment"],
        },
      ),
    /** A new summary: the old one no longer counts. */
    output: OrderDraft,
    errors: ["INVALID_TRANSITION", "NOT_SERVED", "QUOTE_EXPIRED", "NOT_FOUND"],
    shape: "designed",
  },

  accept: {
    kind: "write",
    callers: ["agent-orchestrator"],
    web: vendorDoor,
    /** Without `ref`, it applies to the staff member's single pending order; with several, CONFLICT (§14). */
    input: z.strictObject({
      ref: OrderRef.optional(),
      actor: VendorActor,
      idempotencyKey: IdempotencyKey,
    }),
    output: VendorActionResult,
    errors: [...vendorErrors, "CONFLICT"],
    shape: "designed",
  },

  decline: {
    kind: "write",
    callers: ["agent-orchestrator"],
    web: vendorDoor,
    input: z.strictObject({
      ref: OrderRef.optional(),
      reason: DeclineReason,
      reasonText: text(200).optional(),
      actor: VendorActor,
      idempotencyKey: IdempotencyKey,
    }),
    output: VendorActionResult,
    errors: [...vendorErrors, "CONFLICT"],
    shape: "designed",
  },

  proposeSubstitution: {
    kind: "write",
    callers: ["agent-orchestrator"],
    web: vendorDoor,
    input: z.strictObject({
      ref: OrderRef,
      productId: Uuid,
      /** null: no substitute, so the item is removed and refunded. */
      substituteProductId: Uuid.nullable(),
      actor: VendorActor,
      idempotencyKey: IdempotencyKey,
    }),
    output: VendorActionResult,
    errors: [...vendorErrors, "OUT_OF_STOCK"],
    shape: "designed",
  },

  markReady: {
    kind: "write",
    callers: ["agent-orchestrator"],
    web: vendorDoor,
    input: z.strictObject({ ref: OrderRef, actor: VendorActor, idempotencyKey: IdempotencyKey }),
    output: VendorActionResult,
    errors: vendorErrors,
    shape: "designed",
  },

  verifyPickupCode: {
    kind: "write",
    callers: ["agent-orchestrator"],
    web: vendorDoor,
    input: z.strictObject({
      ref: OrderRef,
      pickupCode: PickupCode,
      actor: VendorActor,
      idempotencyKey: IdempotencyKey,
    }),
    output: VendorActionResult,
    errors: [...vendorErrors, "PICKUP_CODE_INCORRECT", "PICKUP_CODE_LOCKED"],
    sensitive: ["pickupCode"],
    shape: "designed",
  },

  updateBookingStatus: {
    kind: "write",
    callers: ["agent-orchestrator"],
    web: vendorDoor,
    input: z.strictObject({
      ref: OrderRef,
      status: z.enum(["ON_THE_WAY", "STARTED", "DONE", "VENDOR_CANCELLED", "NO_SHOW"]),
      actor: VendorActor,
      idempotencyKey: IdempotencyKey,
    }),
    output: VendorActionResult,
    errors: vendorErrors,
    shape: "designed",
  },

  submitFinalQuote: {
    kind: "write",
    callers: ["agent-orchestrator"],
    web: vendorDoor,
    input: z.strictObject({
      ref: OrderRef,
      finalAmountCents: PositiveCents,
      notes: text(500).optional(),
      actor: VendorActor,
      idempotencyKey: IdempotencyKey,
    }),
    output: VendorActionResult,
    errors: vendorErrors,
    shape: "designed",
  },

  decideDeliveryOverCap: {
    kind: "write",
    callers: ["admin-service"],
    input: z.strictObject({
      orderId: Uuid,
      decision: OverCapDecision,
      approvalIds: z.array(ApprovalId).min(1).max(2),
      idempotencyKey: IdempotencyKey,
    }),
    output: Ack,
    errors: ["APPROVAL_INVALID", "STAFF_APPROVAL_REQUIRED", "INVALID_TRANSITION", "NOT_FOUND"],
    sensitive: ["approvalIds"],
    shape: "documented",
    note: "Open question: your newer rule sends the customer a new summary above the cap. If that also applies after the order is paid and ready, this method, `delivery.over_cap` and `overCapDecisionMinutes` change.",
  },
});
