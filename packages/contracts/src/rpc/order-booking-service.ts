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
  looksLikePhoneNumber,
  looksLikeWebAddress,
  OrderRef,
  page,
  PickupCode,
  Period,
  PositiveCents,
  SummaryHash,
  text,
  Uuid,
} from "../common/primitives";
import { atMcpDoor, defineMethods, VendorPageRequest, viaLink, viaVendorSession } from "./define";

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

/**
 * Where a final price stands (D-166 items 18, 21): waiting for the customer, approved, or
 * declined. A declined first price may be followed by one revision (`revision` 2).
 */
export const FinalQuoteState = z
  .enum(["pending", "approved", "declined"])
  .meta({ id: "FinalQuoteState" });

/** The final price as the booking pages and the agent see it (D-125 item 2, D-166). */
const BookingFinalQuote = z.object({
  /** `itemsSubtotalCents` is the price before tax, call-out included (D-166 item 3). */
  totals: Totals,
  /** The total the customer has already approved (the call-out's summary). */
  approvedCents: Cents,
  state: FinalQuoteState,
  revision: z.union([z.literal(1), z.literal(2)]),
});

/** A pro's notes as the customer sees them (D-169 L2): no web address, no phone number. */
const ProNotes = text(500)
  .refine((v) => !looksLikeWebAddress(v), "Not a web address")
  .refine((v) => !looksLikePhoneNumber(v), "Not a phone number");

/** What the booking pages show (D-125 item 2): call-out approval, on the way, final price. */
export const BookingView = z
  .object({
    serviceName: text(120),
    slotStart: IsoUtc,
    slotEnd: IsoUtc,
    emergency: z.boolean(),
    calloutFeeCents: Cents,
    /** When the pro set off (ON_THE_WAY); the arrival estimate is `etaAt`. */
    setOffAt: IsoUtc.optional(),
    /** When the pro said they arrived (a no-show, D-166 item 7). */
    arrivedAt: IsoUtc.optional(),
    finalQuote: BookingFinalQuote.optional(),
  })
  .meta({ id: "BookingView" });

/** The saved card a final extra would be held on, for "Visa •••• 4242". */
const FinalQuoteCard = z.object({ brand: text(20), last4: z.string().regex(/^\d{4}$/) });

/**
 * The final-price page (D-166 items 2, 3, 4, 18). `extraCents` is how far the total passes what was
 * already approved ("higher" compares the totals); `needsPin` exactly when there is an extra and a
 * saved card pays (a link payer pays the difference by a second link instead).
 */
const FinalQuoteView = z
  .object({
    ref: OrderRef,
    vendorName: text(120),
    serviceName: text(120),
    /** The pro's description of the work (submitFinalQuote's `notes`). */
    work: text(500).optional(),
    totals: Totals,
    approvedCents: Cents,
    extraCents: Cents,
    savedCard: FinalQuoteCard.optional(),
    needsPin: z.boolean(),
    revision: z.union([z.literal(1), z.literal(2)]),
    state: FinalQuoteState,
    summaryHash: SummaryHash,
  })
  .refine((v) => v.extraCents === Math.max(0, v.totals.totalCents - v.approvedCents), {
    message: "extraCents is the total less what was approved, never below 0",
    path: ["extraCents"],
  })
  .refine((v) => v.needsPin === (v.extraCents > 0 && v.savedCard !== undefined), {
    message: "The PIN is needed exactly when the price is higher and a saved card pays",
    path: ["needsPin"],
  });

/** D-136 (added after v1): a delivery draft the courier could not reach, refused before the summary. */
const D136 =
  "D-136 (added after v1): a delivery draft is refused before its summary when the courier could not reach one end. The store has no public phone: NOT_SERVED, and Dovo offers pickup. The customer has no phone at user-service (WhatsApp only): PHONE_REQUIRED (added after v1), and Dovo asks for a phone or offers pickup. Pickup drafts never need either. Nothing is written.";

/** Any staff member of the order's location may act; the service checks the location itself. */
const vendorDoor = viaVendorSession(["owner", "manager", "staff"], { supplied: ["actor"] });
const vendorErrors = ["INVALID_TRANSITION", "NOT_FOUND", "FORBIDDEN"] as const;

/** `cancel` without staff's `cause`: all that Meta Muse's own shape of it is built on. */
const CancelInput = z.strictObject({
  refId: Uuid,
  by: CancelledBy,
  reason: text(300),
  /**
   * false: only work out the refund, so it can be shown first. true: cancel. Designed: the
   * `cancel` tool must show the refund amount before the customer confirms.
   */
  confirm: z.boolean(),
  idempotencyKey: IdempotencyKey,
});

export const orderBookingMethods = defineMethods("order-booking-service", {
  createDraft: {
    kind: "write",
    callers: ["agent-orchestrator"],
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
    callers: ["agent-orchestrator"],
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
    callers: ["agent-orchestrator"],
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
    callers: ["agent-orchestrator"],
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
    callers: ["agent-orchestrator"],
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
    callers: ["agent-orchestrator", "admin-service"],
    // The tracking, approve and pay pages show it. The gateway takes the ref from the link.
    // D-166: the final-price and late-cancel pages read the booking here too.
    web: viaLink(["track", "pin_approve", "pay_link", "final_price", "late_cancel"], {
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
      /** Additive (D-125 item 2, D-166): a booking's call-out, on-the-way and final-price details. */
      booking: BookingView.optional(),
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
    callers: ["agent-orchestrator", "admin-service"],
    input: CancelInput.extend({
      /**
       * Additive (D-241), staff alone: no courier can be had for a READY delivery. Everything goes
       * back to the customer (`keptCents` 0, refund reason `no_courier`) and Hey Dovo pays the store
       * for the prepared items. Only once the customer was sent the `delivery.no_courier` offer and no
       * courier is booked: INVALID_TRANSITION before that, so it is never a way to give back an order
       * a courier can still take. Without it, a staff cancel of a READY order keeps the prepared items'
       * price from the customer, as before.
       */
      cause: z.literal("no_courier").optional(),
    }).refine((input) => input.cause === undefined || input.by === "staff", {
      message: "Only staff may cancel because no courier can be had",
      path: ["cause"],
    }),
    /** `keptCents` is what the customer does not get back (§12). */
    output: z.object({
      cancelled: z.boolean(),
      refundCents: Cents,
      keptCents: Cents,
      /**
       * Additive (D-166 item 17): a booking whose cancel keeps money (a late cancel, §12) is never
       * cancelled here by the customer: `confirm: true` answers `cancelled: false` and this
       * `late_cancel` link, which our code texts (`cancel.confirm`'s `cancelUrl`); the customer
       * confirms on that page with the PIN.
       */
      cancelUrl: HttpsUrl.optional(),
    }),
    errors: ["INVALID_TRANSITION", "NOT_FOUND"],
    sensitiveOutput: ["cancelUrl"],
    shape: "mixed",
    note: "D-166 items 6, 16, 17 for bookings: free (a full refund) at least 24 hours before the slot, or for a booking made less than 24 hours ahead until the pro sets off; otherwise late: nothing back, the pro gets the call-out less commission, Hey Dovo keeps the service fee. A customer's late cancel goes through the `late_cancel` page (`cancelUrl`), never this call; staff (`by: staff`) and the system still cancel here. `cancelUrl` is a live link: agent-orchestrator's code texts it (never the model), and mcp-connector-service drops `cancelUrl` from what it gives Meta Muse, which tells the customer Dovo will text them a link (D-169 L6). `cause: no_courier` (D-241) is staff's alone, for a READY delivery with no courier booked: INVALID_TRANSITION on anything else, a booking included. Until order-booking's own change it is UNAVAILABLE and nothing is cancelled, never an ordinary cancel, which would keep money from the customer.",
  },

  switchFulfilment: {
    kind: "write",
    callers: ["agent-orchestrator"],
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
    input: z
      .strictObject({
        ref: OrderRef,
        /** DONE stays in the schema so an older input still parses; it is refused (note). */
        status: z.enum(["ON_THE_WAY", "STARTED", "DONE", "VENDOR_CANCELLED", "NO_SHOW"]),
        /**
         * Additive (D-166 items 7, 14), with NO_SHOW only: who missed it and when the pro arrived.
         * The pro marks only the customer: a pro no-show is the customer's report, which staff
         * handle through `cancel` (item 19). Optional in the schema so an older input still parses;
         * order-booking refuses NO_SHOW without it (VALIDATION_FAILED).
         */
        noShow: z.strictObject({ missedBy: z.literal("customer"), arrivedAt: IsoUtc }).optional(),
        actor: VendorActor,
        idempotencyKey: IdempotencyKey,
      })
      .refine((input) => input.noShow === undefined || input.status === "NO_SHOW", {
        message: "noShow goes with NO_SHOW only",
        path: ["noShow"],
      }),
    output: VendorActionResult,
    errors: vendorErrors,
    shape: "designed",
    note: "D-166 item 22: DONE is refused (INVALID_TRANSITION) from every door: DONE follows on its own once the final price is approved and charged. It stays in the input's enum so the change is backward compatible (an older input still parses and gets a declared error, never VALIDATION_FAILED); a later version drops it. NO_SHOW (item 7): from ON_THE_WAY only, and only from NO_SHOW_GRACE_MINUTES after the slot starts (INVALID_TRANSITION otherwise); `booking.no_show` then carries `by: user`, `arrivedAt` and `graceEndsAt`.",
  },

  submitFinalQuote: {
    kind: "write",
    callers: ["agent-orchestrator"],
    web: vendorDoor,
    input: z.strictObject({
      ref: OrderRef,
      finalAmountCents: PositiveCents,
      /**
       * The pro's description of the work, shown to the customer (the template's `work`, the page's
       * `work`): no web address or phone number (D-169 L2), so a pro cannot steer the customer off
       * the platform or to a lookalike page.
       */
      notes: ProNotes.optional(),
      actor: VendorActor,
      idempotencyKey: IdempotencyKey,
    }),
    output: VendorActionResult,
    errors: vendorErrors,
    shape: "designed",
    note: "D-166 items 3, 21. `finalAmountCents` is the whole job before tax, call-out included, never below the call-out (VALIDATION_FAILED). From STARTED, and once more after the customer declines (one revised price: the booking is back in STARTED, `getStatus` shows the quote `declined`, revision 1); a third price, or a second after the revision is declined, is INVALID_TRANSITION. Each price gets its own `final_price` link and summary hash; the earlier link stops working (auth-security voids it when the new one is minted, D-169 M2). `notes` refuses a web address or a phone number (VALIDATION_FAILED, D-169 L2).",
  },

  chooseOverCapOption: {
    kind: "write",
    // The customer's reply to the over-cap message, or to `delivery.no_courier` (D-241: the same two
    // choices with the same results), matched in code by agent-orchestrator (a button id
    // or the words PICKUP / CANCEL), never by the model.
    callers: ["agent-orchestrator"],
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
    note: "Needs a READY → READY_FOR_PICKUP transition, which docs/ALGORITHMS.md §5 does not have yet. Also answers `delivery.no_courier` (D-241), its refunds then with the reason `no_courier` (cancel) or `no_courier_pickup`; INVALID_TRANSITION when the order has no open offer (a courier booked meanwhile closes it), and for that one until order-booking's own change.",
  },

  requestExtraConfirmation: {
    kind: "write",
    callers: ["agent-orchestrator"],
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
    // Widened after v1 (D-187), same input and output: `refId` may also name the user's booking
    // once paid, so the agent can text a booking's tracking page.
    callers: ["agent-orchestrator"],
    input: z.strictObject({ refId: Uuid, userId: Uuid, idempotencyKey: IdempotencyKey }),
    output: z.object({ url: HttpsUrl, expiresAt: IsoUtc }),
    errors: ["NOT_FOUND", "UNAVAILABLE"],
    sensitiveOutput: ["url"],
    shape: "designed",
    note: "D-153, D-187. An order: NOT_FOUND unless it is this user's and a delivery. A booking (D-187): NOT_FOUND unless it is this user's and was paid (not DRAFT, SUMMARY_SHOWN, AWAITING_PAYMENT, EXPIRED or FAILED); the link is bound to the booking (`refType: booking`), and its page reads `getStatus`, whose `booking` view carries the service, the slot, the set-off time and the final price. On any failure the agent sends no link rather than the raw courier URL.",
  },

  getFinalQuoteLink: {
    kind: "write",
    // Added after v1 (D-184): agent-orchestrator texts the link the customer needs for a booking's
    // final price, as `getTrackLink` (D-153): the `final_price` page while the price waits (on
    // `booking.final_quote_sent`, sent again as the one reminder), or the difference's pay link
    // once a link payer approved a higher price (`booking.final_quote_answered`).
    callers: ["agent-orchestrator"],
    input: z.strictObject({ refId: Uuid, userId: Uuid, idempotencyKey: IdempotencyKey }),
    output: z.object({
      url: HttpsUrl,
      expiresAt: IsoUtc,
      purpose: z.enum(["final_price", "pay_link"]),
    }),
    errors: ["NOT_FOUND", "UNAVAILABLE"],
    sensitiveOutput: ["url"],
    shape: "designed",
    note: "D-184. NOT_FOUND: not this user's booking, or nothing to answer or pay now (no price waiting in its window, no approved difference unpaid). `final_price`: minted for the current revision (auth-security voids the booking's earlier ones). `pay_link`: the wallet's `createPaymentLink` for `part: final_extra` for the revision under a key per caller key, so an expired link is never terminal (a new key, a new link; the wallet closes the older), and only while 35 minutes or more of the wait are left. Never stored here, never logged; on any failure the agent sends no link.",
  },

  getFinalQuote: {
    kind: "read",
    callers: [],
    // The final-price page's read (D-166 item 18): the gateway supplies the booking and the user
    // from the `final_price` link.
    web: viaLink(["final_price"], { supplied: ["refId", "userId"] }),
    input: z.strictObject({ refId: Uuid, userId: Uuid }),
    output: FinalQuoteView,
    errors: ["NOT_FOUND"],
    shape: "designed",
    note: "D-166 items 2, 3, 4, 18. NOT_FOUND: not this user's booking, or no final price sent yet. The newest price is shown, with its state and its `summaryHash`. An earlier price's link is voided when a revision's is minted, so it does not reach this read; should one still be open, the page compares the link's `summaryHash` (resolveLink's LinkView) with this one and, when they differ, shows \"this price was replaced\" and offers neither the PIN nor an answer (D-169 M2).",
  },

  answerFinalQuote: {
    kind: "write",
    callers: [],
    // The final-price page's Approve and Decline (D-166 item 18), behind Turnstile.
    web: viaLink(["final_price"], { supplied: ["refId", "userId"] }),
    input: z.strictObject({
      refId: Uuid,
      userId: Uuid,
      /** The price the page showed (`getFinalQuote`); a newer price answers SUMMARY_CHANGED. */
      summaryHash: SummaryHash,
      answer: z.enum(["approve", "decline"]),
      idempotencyKey: IdempotencyKey,
    }),
    /**
     * `next`: `none` when nothing more is asked (approved within what was approved, so the booking
     * is charged and completes; or declined), `pay_link_texted` when a link payer's higher price was
     * approved and our code texts a pay link for the difference (`part: final_extra`, D-166 item 4).
     */
    output: z.object({
      ref: OrderRef,
      status: BookingStatus,
      next: z.enum(["none", "pay_link_texted"]),
    }),
    errors: ["SUMMARY_CHANGED", "FORBIDDEN", "INVALID_TRANSITION", "NOT_FOUND"],
    shape: "designed",
    note: "D-166 items 2, 4, 5, 18, 21. FORBIDDEN: `approve` on a price that needs the PIN (higher, saved card): the page takes the PIN with `verifyPin` on the same link instead, and `pin.verified` (purpose `final_price`) is the approval. INVALID_TRANSITION: the price was already answered, or the wait ended (24 hours, or D-165's hold deadline, whichever first). A decline tells the pro, who may send one revised price (`submitFinalQuote`). Nothing above the approved amount is ever charged without this approval, the PIN or the second payment. Once the price is answered (here, or by the PIN's `pin.verified`), order-booking uses the link up (auth-security `consumeSecureLinks`), and after any answer our code texts \"Done. Not you? Tap here\" with a `not_me` link (D-079 item 2; D-169 M3).",
  },
});

/**
 * order-booking's entrypoint for Meta Muse (the owner's decision of 2026-12-23; docs/ALGORITHMS.md
 * §24): the methods its tools use, each in the shape of `orderBookingMcpMethods` below. Bound by
 * mcp-connector-service alone.
 */
export const ORDER_BOOKING_MCP_ENTRYPOINT = {
  name: "McpApi",
  boundBy: ["mcp-connector-service"],
  methods: [
    "createDraft",
    "updateDraft",
    "switchFulfilment",
    "requestConfirmation",
    "createBookingDraft",
    "requestBookingConfirmation",
    "getStatus",
    "cancel",
  ],
} as const;

/** Whose order it is and which linked client asks (`redeemClientLink`), on every write. */
const onBehalf = { userId: Uuid, clientId: Uuid };

/** The same note on each method that names an existing draft or order. */
const OWN_ORDERS_ONLY =
  "Meta Muse's door (2026-12-23). `userId` is the linked customer, from the connector's own token, never from a tool's argument: a draft or an order that is not that customer's is NOT_FOUND, exactly as one that does not exist, and nothing is read from it or written.";

/**
 * What a draft tells Meta Muse: the order and its amounts, never the saved card (brand, last four).
 * `paymentPlan` stays, since the summary must say how the total is paid. The PIN page shows the card.
 */
const McpOrderDraft = OrderDraft.omit({ savedCard: true });
const McpBookingDraft = BookingDraft.omit({ savedCard: true });

/**
 * The methods as Meta Muse's connector calls them: the same methods and versions, with the
 * customer's id required on every one, so the connector cannot name an order without saying whose
 * it is. Every write also names the linked client, whose first 24 hours of PIN-approved card holds
 * share one cap (§24). A connector-only shape, outside `RPC`: the plain methods above are unchanged
 * for agent-orchestrator, admin-service and the pages, and do not list the connector as a caller.
 * Nothing here charges: a confirmation still needs the summary's hash, and the PIN or the payment
 * on our own page (golden rule 8). No answer carries an address, a person's name or a phone number;
 * test/muse.test.ts lists every field of each.
 */
export const orderBookingMcpMethods = defineMethods("order-booking-service", {
  createDraft: {
    ...atMcpDoor(orderBookingMethods.createDraft),
    input: orderBookingMethods.createDraft.input.safeExtend(onBehalf),
    output: McpOrderDraft,
  },

  updateDraft: {
    ...atMcpDoor(orderBookingMethods.updateDraft),
    input: orderBookingMethods.updateDraft.input.safeExtend(onBehalf),
    output: McpOrderDraft,
    note: OWN_ORDERS_ONLY,
  },

  switchFulfilment: {
    ...atMcpDoor(orderBookingMethods.switchFulfilment),
    input: orderBookingMethods.switchFulfilment.input.safeExtend(onBehalf),
    output: McpOrderDraft,
    note: OWN_ORDERS_ONLY,
  },

  requestConfirmation: {
    ...atMcpDoor(orderBookingMethods.requestConfirmation),
    input: orderBookingMethods.requestConfirmation.input.safeExtend(onBehalf),
    note: `${OWN_ORDERS_ONLY} The links go only to notification-service's \`sendClientLink\`; Muse gets a status and the last two digits of the phone.`,
  },

  createBookingDraft: {
    ...atMcpDoor(orderBookingMethods.createBookingDraft),
    // No photo keys: they name files in our private bucket, and no Muse tool uploads one.
    input: orderBookingMethods.createBookingDraft.input
      .omit({ photoKeys: true })
      .safeExtend(onBehalf),
    output: McpBookingDraft,
    note: "Bookings stay in the contract; product orders are submitted to Meta first (2026-12-23).",
  },

  requestBookingConfirmation: {
    ...atMcpDoor(orderBookingMethods.requestBookingConfirmation),
    input: orderBookingMethods.requestBookingConfirmation.input.safeExtend(onBehalf),
    note: `${OWN_ORDERS_ONLY} The links go only to notification-service's \`sendClientLink\`.`,
  },

  getStatus: {
    ...atMcpDoor(orderBookingMethods.getStatus),
    input: orderBookingMethods.getStatus.input.safeExtend({ userId: Uuid }),
    /** Without the courier's page: it shows where the customer lives (§24). */
    output: orderBookingMethods.getStatus.output.omit({ courierTrackingUrl: true }),
    note: OWN_ORDERS_ONLY,
  },

  cancel: {
    ...atMcpDoor(orderBookingMethods.cancel),
    input: CancelInput.extend({ ...onBehalf, by: z.literal("user") }),
    note: `${OWN_ORDERS_ONLY} Always as the customer. \`confirm: true\` cancels only for a full refund (§24): a booking's late cancel answers \`cancelUrl\`, which goes only to \`sendClientLink\`, and an order's cancel that would keep money is INVALID_TRANSITION until its own page exists.`,
  },
});
