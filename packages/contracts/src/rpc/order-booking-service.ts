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
  Cents,
  HttpsUrl,
  IdempotencyKey,
  IsoUtc,
  OrderRef,
  page,
  PickupCode,
  Period,
  PositiveCents,
  SummaryHash,
  text,
  Uuid,
} from "../common/primitives";
import { defineMethods, VendorPageRequest, viaLink, viaVendorSession } from "./define";

/**
 * order-booking-service: every order and booking from draft to completion (docs/ALGORITHMS.md
 * §3–5, §12, §17, §19). It never moves money itself; it calls the wallet.
 *
 * Vendor actions end in the same method whichever door they came through (dashboard, typed text,
 * button): each takes the verified `actor` (docs/AUTH.md §6: staff id, vendor, role, locations and
 * door). From the dashboard, api-gateway builds it from the session with `via: "portal"`; by text,
 * agent-orchestrator builds it from the verified staff phone. A browser can never send it.
 */

/** Who cancelled (§12). */
export const CancelledBy = z
  .enum(["user", "vendor", "staff", "system"])
  .meta({ id: "CancelledBy" });

/** The short list a vendor picks from when declining (§17). */
export const DeclineReason = z
  .enum(["out_of_stock", "too_busy", "closing_soon", "other"])
  .meta({ id: "DeclineReason" });

/**
 * The customer's answer when the courier costs more than the cap even after a re-quote (D-022).
 * Paying the extra is not a choice here: it is a YES on the extra summary (requestExtraConfirmation).
 */
export const OverCapChoice = z.enum(["pickup", "cancel"]).meta({ id: "OverCapChoice" });

/**
 * The saved card a draft will be paid with, for the summary's payment line (D-134, D-156): present
 * only when the plan is a PIN-approved hold on the customer's default saved card.
 */
const DraftCard = z
  .object({ brand: text(20), last4: z.string().regex(/^\d{4}$/) })
  .meta({ id: "DraftCard" });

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
    /** Additive (D-156): the saved card of a PIN-approved plan, for "Pay with Visa •••• 4242". */
    savedCard: DraftCard.optional(),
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
    /** Additive (D-156): the saved card of a PIN-approved plan, for "Pay with Visa •••• 4242". */
    savedCard: DraftCard.optional(),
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

/** Who did the last thing on an order, for the inbox ("Accepted by Ama, by text, 3:42 pm"). */
const LastAction = z.object({
  status: z.union([OrderStatus, BookingStatus]),
  byName: text(80).optional(),
  via: z.enum(["portal", "sms", "rcs", "whatsapp", "system", "link"]),
  at: IsoUtc,
});

/** One order in the vendor's list. The customer's first name only: never a phone number (AUTH.md §7). */
export const VendorOrderRow = z
  .object({
    orderId: Uuid,
    ref: OrderRef,
    status: OrderStatus,
    fulfilment: Fulfilment,
    locationId: Uuid,
    customerFirstName: text(60).optional(),
    itemsSummary: text(300),
    itemsSubtotalCents: Cents,
    createdAt: IsoUtc,
    acceptDeadline: IsoUtc.optional(),
    readyAt: IsoUtc.optional(),
    lastAction: LastAction.optional(),
  })
  .meta({ id: "VendorOrderRow" });

export const VendorBookingRow = z
  .object({
    bookingId: Uuid,
    ref: OrderRef,
    status: BookingStatus,
    serviceName: text(120),
    customerFirstName: text(60).optional(),
    slotStart: IsoUtc,
    slotEnd: IsoUtc,
    emergency: z.boolean(),
    calloutFeeCents: Cents,
    lastAction: LastAction.optional(),
  })
  .meta({ id: "VendorBookingRow" });

/** D-136 (added after v1): a delivery draft the courier could not reach, refused before the summary. */
const D136 =
  "D-136 (added after v1): a delivery draft is refused before its summary when the courier could not reach one end. The store has no public phone: NOT_SERVED, and Dovo offers pickup. The customer has no phone at user-service (WhatsApp only): PHONE_REQUIRED (added after v1), and Dovo asks for a phone or offers pickup. Pickup drafts never need either. Nothing is written.";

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
      "PHONE_REQUIRED",
    ],
    shape: "mixed",
    note: D136,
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
      "PHONE_REQUIRED",
    ],
    shape: "designed",
    note: D136,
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
    /** FIRST_NAME_REQUIRED (D-129, added after v1): a delivery for a customer with no first name. */
    errors: [...confirmErrors, "FIRST_NAME_REQUIRED"],
    sensitiveOutput: ["pinLinkUrl", "payLinkUrl"],
    shape: "documented",
    note: "FIRST_NAME_REQUIRED (D-129): a delivery order whose customer has no first name at user-service (an older account, or a name erased); Dovo asks for it, saves it to the profile and asks again with the same summary. Pickup orders never need it. The name is never invented. On the agent's door (AgentApi, D-131 item 2) SUMMARY_CHANGED also means the current summary was not marked shown (`markSummaryShown`) in its 30 minutes: the agent's code sends the summary again and marks it. Meta Muse's door does not require the mark.",
  },

  markSummaryShown: {
    kind: "write",
    callers: ["agent-orchestrator"],
    /**
     * The agent's code, after the summary template for this draft was sent: the summary's
     * `summaryTtlMin` (30 minutes) counts from now (§4). Never a model tool (golden rule 8).
     */
    input: z.strictObject({
      draftId: Uuid,
      summaryHash: SummaryHash,
      idempotencyKey: IdempotencyKey,
    }),
    output: z.object({ draftId: Uuid, summaryHash: SummaryHash, summaryExpiresAt: IsoUtc }),
    errors: ["SUMMARY_CHANGED", "INVALID_TRANSITION", "NOT_FOUND"],
    shape: "designed",
    note: "D-128 item 2 (added after v1). SUMMARY_CHANGED when the hash is not the draft's current summary or that summary has expired (an expired summary is never brought back: the agent asks for a new one); INVALID_TRANSITION once the draft is past its summary. The draft's own answer still starts the window, so a caller that never marks (Meta Muse) keeps working.",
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
    errors: ["INVALID_TRANSITION", "NOT_SERVED", "QUOTE_EXPIRED", "NOT_FOUND", "PHONE_REQUIRED"],
    shape: "designed",
    note: D136,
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

  chooseOverCapOption: {
    kind: "write",
    // The customer's reply to the over-cap message, matched in code by agent-orchestrator (a button id
    // or the words PICKUP / CANCEL), never by the model.
    callers: ["agent-orchestrator", "mcp-connector-service"],
    input: z.strictObject({
      orderId: Uuid,
      userId: Uuid,
      choice: OverCapChoice,
      idempotencyKey: IdempotencyKey,
    }),
    /**
     * "pickup": the order becomes a pickup order, the delivery fee and its tax are refunded and the
     * customer gets a pickup code. "cancel": everything is refunded and the platform pays the vendor
     * for the prepared items (wallet.compensateVendor).
     */
    output: z.object({ ref: OrderRef, status: OrderStatus, refundCents: Cents }),
    errors: ["INVALID_TRANSITION", "NOT_FOUND"],
    shape: "designed",
    note: "Needs a READY → READY_FOR_PICKUP transition, which docs/ALGORITHMS.md §5 does not have yet.",
  },

  requestExtraConfirmation: {
    kind: "write",
    callers: ["agent-orchestrator", "mcp-connector-service"],
    /**
     * The customer said YES to paying the extra courier cost: the same checks as requestConfirmation
     * (hash, freshness), then a PIN link for the wallet part or a payment link. Never charged without it.
     */
    input: z.strictObject({
      orderId: Uuid,
      userId: Uuid,
      summaryHash: SummaryHash,
      idempotencyKey: IdempotencyKey,
    }),
    output: AwaitingPayment,
    errors: [...confirmErrors],
    sensitiveOutput: ["pinLinkUrl", "payLinkUrl"],
    shape: "designed",
  },

  listVendorOrders: {
    kind: "read",
    callers: [],
    // The vendor and its locations come from the verified actor; staff see only their locations.
    web: viaVendorSession(["owner", "manager", "staff"], {
      supplied: ["actor"],
      vendorStatus: "approved_or_inactive",
    }),
    input: z.strictObject({
      actor: VendorActor,
      status: z.array(OrderStatus).min(1).max(10).optional(),
      period: Period.optional(),
      locationId: Uuid.optional(),
      page: VendorPageRequest.prefault({}),
    }),
    output: page(VendorOrderRow),
    errors: ["FORBIDDEN"],
    shape: "designed",
  },

  listVendorBookings: {
    kind: "read",
    callers: [],
    web: viaVendorSession(["owner", "manager", "staff"], {
      supplied: ["actor"],
      vendorStatus: "approved_or_inactive",
    }),
    input: z.strictObject({
      actor: VendorActor,
      status: z.array(BookingStatus).min(1).max(10).optional(),
      period: Period.optional(),
      page: VendorPageRequest.prefault({}),
    }),
    output: page(VendorBookingRow),
    errors: ["FORBIDDEN"],
    shape: "designed",
  },

  getTrackLink: {
    kind: "write",
    // On order-booking's AgentApi (D-153): agent-orchestrator texts our short `track` link when the
    // courier picks the order up, never the courier's raw URL. order-booking checks the order is the
    // user's and a delivery, then asks auth-security for a `track` link (7 days, read-only).
    callers: ["agent-orchestrator"],
    input: z.strictObject({ refId: Uuid, userId: Uuid, idempotencyKey: IdempotencyKey }),
    output: z.object({ url: HttpsUrl, expiresAt: IsoUtc }),
    errors: ["NOT_FOUND", "UNAVAILABLE"],
    sensitiveOutput: ["url"],
    shape: "designed",
    note: "D-153. NOT_FOUND: not this user's order, or not a delivery. On any failure the agent sends no link rather than the raw courier URL.",
  },
});
