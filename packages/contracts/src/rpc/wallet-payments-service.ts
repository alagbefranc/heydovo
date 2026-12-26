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
  OneTimeSecret,
  page,
  PageRequest,
  Period,
  PositiveCents,
  SignedCents,
  SummaryHash,
  text,
  Timezone,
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
 * A Stripe SetupIntent's client secret (`seti_…_secret_…`), handed only to the Vault page that
 * started adding a card, so Stripe's card form can save it (D-089, D-156). Never logged, stored or
 * put in a URL; the card is saved by the verified `setup_intent.succeeded` webhook, never by a page.
 */
export const SetupClientSecret = z
  .string()
  .max(200)
  .regex(/^seti_.+_secret_.+$/)
  .meta({ id: "SetupClientSecret" });

/**
 * A saved card as anyone outside Stripe sees it (D-089, D-091 item 7): the Vault's own id, the
 * brand, the last 4 digits and the expiry. Never a card number or a Stripe id.
 */
export const SavedCard = z
  .object({
    cardId: Uuid,
    /** Stripe's brand name, for example "visa" or "mastercard". */
    brand: text(20),
    last4: z.string().regex(/^\d{4}$/),
    expMonth: z.int().min(1).max(12),
    expYear: z.int().min(2000).max(2100),
  })
  .meta({ id: "SavedCard" });

/**
 * The customer's saved cards in the Vault, after the PIN; at most one is the default. The cap of 10
 * (D-156 item 7) is kept where a card is saved, never by this list: a Vault over it (a card saved
 * before the cap) still opens, so a card can be removed.
 */
const SavedCards = z
  .array(SavedCard.extend({ isDefault: z.boolean() }))
  .refine((cards) => cards.filter((card) => card.isDefault).length <= 1, {
    message: "At most one default card",
  });

/**
 * The saved cards on the approve page, before the PIN: brand and last 4 only. The expiry month is
 * support's identity check (docs/AUTH.md §2, D-091 item 1), so it stays behind the PIN (getVault)
 * and never shows on a link alone.
 */
const CardChoices = z
  .array(
    SavedCard.pick({ cardId: true, brand: true, last4: true }).extend({ isDefault: z.boolean() }),
  )
  .refine((cards) => cards.filter((card) => card.isDefault).length <= 1, {
    message: "At most one default card",
  });

/**
 * The Dovo Points the Vault shows (D-089 item 5): the balance (below zero after a clawback, our
 * call) and the points still arriving, 7 days after an order completes.
 */
const VaultPoints = z.object({
  balance: z.int().min(-10_000).max(10_000),
  arriving: z.array(z.object({ points: z.int().min(1).max(1000), arrivesAt: IsoUtc })).max(50),
});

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
    "no_courier",
    "no_courier_pickup",
    "dispute_outcome",
    "goodwill",
    "other",
  ])
  .meta({ id: "RefundReasonKind" });

/**
 * System refunds: decided by policy, sent by order-booking, no staff approval (D-026). `item_issue`
 * is "missing or wrong items reported with a photo" and must carry that photo. The two `over_cap_*`
 * reasons are the customer's choice when the courier costs more than the cap (D-022). The two
 * `no_courier*` reasons are for a ready order no courier could be had for (D-241): `no_courier` gives
 * everything back when it is cancelled (told in the cancellation's own text), `no_courier_pickup` the
 * delivery fee, its tax and any extra when the customer picks it up (told in a text of its own).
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
  "no_courier",
  "no_courier_pickup",
] as const;

/**
 * Refunds a person decided: always with staff approval ids. One approver up to
 * `refundTwoPersonThresholdCents`, two above it, and a second approver once a staff member passes
 * `refundStaffDailyCapCents` in 24 hours (D-026; auth-security counts this when it redeems them).
 */
export const PERSON_DECIDED_REFUNDS = ["dispute_outcome", "goodwill", "other"] as const;

/**
 * Which part of an order or booking a hold or payment link pays for: the order (or the booking's
 * call-out), the extra courier cost the customer agreed to (D-022), or a booking's final price above
 * what was already approved (`final_extra`, D-166 items 4 and 14: a second PIN hold on the saved
 * card, or a pay link for the difference). `final_extra` is for a booking only.
 */
export const PaymentPart = z
  .enum(["order", "delivery_extra", "final_extra"])
  .meta({ id: "PaymentPart" });

/** `final_extra` pays a booking's final price, so it never names an order (D-166 item 14). */
const finalExtraOnBooking = (input: { refType: string; part?: string | undefined }): boolean =>
  input.part !== "final_extra" || input.refType === "booking";
const FINAL_EXTRA_ON_BOOKING = {
  message: "The final_extra part is for a booking only",
  path: ["part"],
};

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

/**
 * One period of a store's money. `refundsCents`: what refunds made in the period took off the
 * store's credit in the ledger, for every reason, never what the customer got back (the owner,
 * 2026-12-23); getVendorEarnings' is the same figure.
 */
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
    // D-156: no balance any more (D-089); answers 0 until its callers move. The points balance
    // comes with the points work.
    deprecated: { since: "2026-12-06" },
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
    note: "D-156: deprecated with nothing in its place: Hey Dovo holds no balance (D-089). It answers 0 until agent-orchestrator, order-booking and user-service stop calling it; the Dovo Points balance is the points work's read.",
  },

  createTopUpLink: {
    kind: "write",
    deprecated: { since: "2026-12-06", use: "createVaultLink" },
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
    note: "D-156: deprecated for createVaultLink; refuses LIMIT_EXCEEDED since D-089 (no top-ups). One name, two destinations: from the agent the URL is the secure top-up page; from that page it is Stripe Checkout.",
  },

  createVaultLink: {
    kind: "write",
    callers: ["agent-orchestrator"],
    // D-156 item 2: the agent asks ("show my Vault"); the wallet mints the `vault` link at
    // auth-security and our code texts it. The URL never goes to the model or to Muse.
    input: z.strictObject({ userId: Uuid, idempotencyKey: IdempotencyKey }),
    output: z.object({ url: HttpsUrl, expiresAt: IsoUtc }),
    errors: ["PIN_LOCKED", "PIN_RESET_REQUIRED", "NOT_FOUND", "RATE_LIMITED"],
    sensitiveOutput: ["url"],
    shape: "designed",
    note: "D-156. 15 minutes (D-091 item 2). Made while the Vault is read-only too (a freeze, after a reset: the customer can still look), and while a SIM-change block or a long-inactive reset closes it (D-156 item 15: the page then refuses to open, BLOCKED, and the customer hears why); refused when the PIN is locked or never set, since the Vault opens only with the PIN (PIN_LOCKED, PIN_RESET_REQUIRED: Dovo offers the reset instead; D-156 item 6: a locked PIN keeps the Vault closed until the reset). Capped like every link texted on words nobody verified (D-081 C13: RATE_LIMITED), so a model asked again and again cannot flood the customer with live links.",
  },

  getVault: {
    // A write: it redeems the one-time pass, which makes a repeat safe by itself (used once, D-156
    // item 3): a repeat is APPROVAL_INVALID, and after a lost answer the page asks for the PIN again.
    kind: "write",
    idempotency: "token",
    callers: [],
    // The Vault page, after the PIN (D-156 item 3): the gateway resolves the `vault` link and
    // supplies the user; the wallet redeems the pass (action `open`) with auth-security first.
    web: viaLink(["vault"], { supplied: ["userId"] }),
    input: z.strictObject({ userId: Uuid, vaultPass: OneTimeSecret }),
    output: z.object({ cards: SavedCards, points: VaultPoints }),
    errors: ["APPROVAL_INVALID"],
    sensitive: ["vaultPass"],
    shape: "designed",
    note: "D-156. Only brand, last 4, expiry and the default of each card (D-091 item 7). The pass is used once (D-156 item 3): a repeat with it is APPROVAL_INVALID, so a replayed request shows nothing, and after a lost answer the page asks for the PIN again. Nothing of the answer is stored. The referral code shown in the Vault (D-089) comes with the points work.",
  },

  startCardSetup: {
    // Made safe by its pass, as getVault (used once, D-156 item 3): a repeat is APPROVAL_INVALID,
    // so the SetupIntent's secret is never stored for a replay to collect.
    kind: "write",
    idempotency: "token",
    callers: [],
    // Adding a card (D-156 item 3): a Stripe Customer if needed and a SetupIntent; the page confirms
    // it with Stripe's card form. The pass's action is `add_card`.
    web: viaLink(["vault"], { supplied: ["userId"] }),
    input: z.strictObject({ userId: Uuid, vaultPass: OneTimeSecret }),
    output: z.object({ clientSecret: SetupClientSecret }),
    errors: ["APPROVAL_INVALID", "LIMIT_EXCEEDED"],
    sensitive: ["vaultPass"],
    sensitiveOutput: ["clientSecret"],
    shape: "designed",
    note: "D-156. A customer keeps at most 10 saved cards (D-156 item 7): an 11th is refused here (LIMIT_EXCEEDED). The webhook checks the cap again, so two setups started together cannot pass the cap, and asks auth-security whether the Vault may still change (D-156 item 12): when it may not right now (a freeze, a SIM-change block, a long-inactive reset, the 24 hours after a reset, a lock) or the PIN was reset or changed since the setup began, it saves no card and detaches the payment method at Stripe; when auth-security cannot answer, it answers 500 so Stripe redelivers, saving and detaching nothing. The card is saved only by the verified `setup_intent.succeeded` webhook, never by the page. The pass is used once: a repeat is APPROVAL_INVALID, and after a lost answer the page asks for the PIN again (a SetupIntent left unconfirmed adds nothing). The client secret is never logged or stored.",
  },

  setDefaultCard: {
    kind: "write",
    callers: [],
    web: viaLink(["vault"], { supplied: ["userId"] }),
    input: z.strictObject({
      userId: Uuid,
      cardId: Uuid,
      vaultPass: OneTimeSecret,
      idempotencyKey: IdempotencyKey,
    }),
    output: Ack,
    errors: ["APPROVAL_INVALID", "NOT_FOUND"],
    sensitive: ["vaultPass"],
    shape: "designed",
    note: "D-156. The pass's action is `set_default`, bound to this card. A same-key repeat gets the wallet's stored answer once the change was made, the pass not redeemed again; if it was not made, nothing is stored and the repeat redeems the pass anew, which is refused (APPROVAL_INVALID) once the pass was used, and the page asks for the PIN again. The answer stays `Ack`, with no card data, since it is kept for that repeat.",
  },

  removeCard: {
    kind: "write",
    callers: [],
    web: viaLink(["vault"], { supplied: ["userId"] }),
    input: z.strictObject({
      userId: Uuid,
      cardId: Uuid,
      vaultPass: OneTimeSecret,
      idempotencyKey: IdempotencyKey,
    }),
    output: Ack,
    errors: ["APPROVAL_INVALID", "NOT_FOUND", "OPEN_HOLDS"],
    sensitive: ["vaultPass"],
    shape: "designed",
    note: "D-156. The pass's action is `remove_card`, bound to this card. Refused while any hold of the customer's is open (OPEN_HOLDS; the wallet's rule since step 12, services/wallet-payments-service/src/vault.ts); removing the default makes the next card the default. A same-key repeat gets the wallet's stored answer once the change was made, the pass not redeemed again; if it was not made, nothing is stored and the repeat redeems the pass anew, which is refused (APPROVAL_INVALID) once the pass was used, and the page asks for the PIN again. The answer stays `Ack`, with no card data, since it is kept for that repeat.",
  },

  listCards: {
    kind: "read",
    callers: [],
    // The approve page (D-156 item 1, D-089 "Paying for an order"): "Paying with Visa •••• 4242 ·
    // change" before the PIN; the gateway resolves the `pin_approve` link and supplies the user.
    web: viaLink(["pin_approve"], { supplied: ["userId"] }),
    input: z.strictObject({ userId: Uuid }),
    output: z.object({ cards: CardChoices }),
    errors: [],
    shape: "designed",
    note: "D-156. The card chosen here is for this order only and travels with the PIN (`verifyPin.savedCardId`, bound by `redeemApproval`). Brand, last 4 and the default only: no expiry before the PIN (docs/AUTH.md §2's identity check).",
  },

  getDefaultCard: {
    kind: "read",
    callers: ["order-booking-service"],
    // D-156 item 1: order-booking chooses PIN or pay link (a saved card is needed for the PIN) and
    // names the card in the summary's payment line (D-134).
    input: z.strictObject({ userId: Uuid }),
    output: z.object({
      card: SavedCard.pick({ cardId: true, brand: true, last4: true }).nullable(),
    }),
    errors: [],
    shape: "designed",
    note: "D-156. `card: null` when the customer has no saved card (every plan is then a pay link). The id, brand and last 4 only: the summary needs no more (`DraftCard`), and the expiry month is support's identity check (docs/AUTH.md §2), kept by the wallet.",
  },

  hold: {
    kind: "write",
    callers: ["order-booking-service"],
    input: z
      .strictObject({
        userId: Uuid,
        refType: RefType,
        refId: Uuid,
        amountCents: PositiveCents,
        approvalId: ApprovalId,
        /**
         * Absent means "order". A second hold for the agreed extra courier cost uses "delivery_extra"
         * (D-022); a booking's second PIN hold for a final price above the approved amount uses
         * "final_extra" (D-166 items 4, 14), with the approval from the final-price page's PIN.
         */
        part: PaymentPart.optional(),
        /**
         * The saved card the customer chose on the payment page, for this order only (D-089; the
         * Vault's id, never Stripe's). Additive, step 12. Pass the approval's `savedCardId` from
         * `pin.verified`: every approval names its card since D-156's owner amendment of 2026-12-07,
         * and is redeemed only with that card, so a hold without one is never placed (APPROVAL_INVALID,
         * unless the wallet's earlier checks refuse it first).
         */
        savedCardId: Uuid.optional(),
        /**
         * Dovo Points the customer chose to use, already taken off `amountCents` (the card amount):
         * at most 3 (D-089 item 5). Absent means 0. Additive, step 12.
         */
        pointsUsed: z.int().min(0).max(3).optional(),
        idempotencyKey: IdempotencyKey,
      })
      .refine(finalExtraOnBooking, FINAL_EXTRA_ON_BOOKING),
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
      })
      .refine(finalExtraOnBooking, FINAL_EXTRA_ON_BOOKING),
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
        /**
         * The order line, when the refund is for one item. A refund is idempotent per ref, reason,
         * item and `part`: every item's refund must name its item, or the second one is refused.
         */
        itemId: Uuid.optional(),
        /**
         * Which payment is given back, as on `hold` and `createPaymentLink`: named, only that
         * part's money is used, and it is a refund of its own beside the order's with the same
         * reason (D-223). Absent, as before: the whole order or booking, whichever part paid.
         */
        part: PaymentPart.optional(),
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
      )
      .refine(finalExtraOnBooking, FINAL_EXTRA_ON_BOOKING),
    output: z.object({ refundId: Uuid, refundedCents: Cents, destination: RefundDestination }),
    errors: [
      "REFUND_EXCEEDS_PAID",
      "STAFF_APPROVAL_REQUIRED",
      "APPROVAL_INVALID",
      "REVIEW_REQUIRED",
      "NOT_FOUND",
      "CONFLICT",
    ],
    sensitive: ["approvalIds"],
    shape: "mixed",
    note: "Photo refunds (`item_issue`) are automatic up to `photoRefunds` per customer in a rolling window (default 2 refunds and $75 in 30 days, counting this one). Above it nothing moves: REVIEW_REQUIRED, the wallet publishes `refund.review_required` and staff decide; never an automatic denial (D-038). CONFLICT (D-223): an earlier refund has the same ref, reason, item and part but another amount, so this is not that refund asked again; nothing moves, and it is never answered with the earlier one. The same amount answers the earlier refund, as before.",
  },

  compensateVendor: {
    kind: "write",
    callers: ["order-booking-service"],
    /**
     * The customer got everything back through no fault of the store (an over-cap delivery cancelled,
     * D-022; no courier to be had, D-241); the platform still pays the vendor for the prepared items. Posted refund_expense → vendor_payable, bounded by
     * the order's items subtotal.
     */
    input: z.strictObject({
      refType: RefType,
      refId: Uuid,
      vendorId: Uuid,
      amountCents: PositiveCents,
      reasonKind: z.enum(["over_cap_cancel", "no_courier"]),
      idempotencyKey: IdempotencyKey,
    }),
    output: z.object({ compensationId: Uuid, amountCents: Cents }),
    errors: ["REFUND_EXCEEDS_PAID", "NOT_FOUND", "CONFLICT"],
    shape: "designed",
    note: "The amount is the items subtotal minus the normal commission (2026-11-30). Tax treatment [CONFIRM with the accountant]; until then no customer tax, since the customer got a full refund. Also used when nobody answers and the rise is above deliveryAbsorbMaxCents. Once per order whatever the reason: a second one is CONFLICT. `no_courier` (D-241) is VALIDATION_FAILED here, as it and `no_courier_pickup` are on `refund`, until the wallet's own change.",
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

  getPayoutSetup: {
    kind: "read",
    callers: [],
    // D-256: the store's owner alone. `any` as for the link above, and as there the wallet refuses a
    // rejected or closed store (D-248). It answers where the set-up stands and nothing of the
    // account, so it asks for no fresh 2FA.
    web: viaVendorSession(["owner"], { supplied: ["actor"], vendorStatus: "any" }),
    input: z.strictObject({ actor: VendorActor }),
    output: z.object({
      /**
       * `not_started`: no payout account. `action_needed`: Stripe is waiting for the owner.
       * `in_review`: Stripe is checking, or said anything this list has no word for. `ready`: it can
       * be paid. `blocked`: Stripe will not pay this store as it is. `unknown`: Stripe could not say
       * just now; nothing is known to have changed.
       */
      state: z.enum(["not_started", "action_needed", "in_review", "ready", "blocked", "unknown"]),
      /**
       * Only with `action_needed`, when Stripe gives a time and nothing is past due already: the
       * soonest of everything still open, which may be a part that waits on Stripe, not the owner.
       */
      dueBy: IsoUtc.optional(),
    }),
    errors: ["FORBIDDEN"],
    shape: "designed",
    note: "Read from Stripe at each call, once, kept nowhere: a Stripe that does not say is the state `unknown`, never a guess. UNAVAILABLE only for the wallet's own database. FORBIDDEN for a rejected or closed store.",
  },

  closeWallet: {
    kind: "write",
    // D-156: no wallet to close (D-089); closing an account removes the saved cards (D-091 item 4).
    deprecated: { since: "2026-12-06" },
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
    note: "D-156: deprecated with nothing in its place: there is no wallet to close (D-089); closing an account removes the saved cards at Stripe and cancels the points (D-091 item 4). It refunds nothing until user-service and admin-service stop calling it. The owner's own closing (the privacy page, or user-service closing the account): the wallet first confirms the OTP step with auth-security.verifyStepUp(userId, close_wallet), else OTP_REQUIRED; it never sees a link token (D-038). A staff closing needs no step-up: the redeemed approvals are its proof, whether admin-service calls directly or user-service passes the approvals on for a staff account closing.",
  },

  getVendorStatement: {
    kind: "read",
    callers: [],
    // The store's owner alone (the owner, 2026-12-23; AUTH.md §7); the scope comes from the verified actor.
    web: viaVendorSession(["owner"], {
      supplied: ["actor"],
      vendorStatus: "approved_or_inactive",
    }),
    /** `period`: the store's own calendar days, midnight to midnight in its timezone. */
    input: z.strictObject({ actor: VendorActor, period: Period, format: z.enum(["json", "csv"]) }),
    /** `timezone`: the one the days were cut in, so the page can name it. */
    output: z.union([
      z.object({
        format: z.literal("json"),
        timezone: Timezone.optional(),
        lines: z.array(StatementLine).max(100),
        totalPaidCents: Cents,
      }),
      z.object({
        format: z.literal("csv"),
        timezone: Timezone.optional(),
        filename: text(120),
        csv: z.string().max(2_000_000),
      }),
    ]),
    errors: ["FORBIDDEN"],
    shape: "mixed",
    note: "The owner, 2026-12-23: the owner role only, and the days are the store's own. The wallet reads the timezone from vendor-service (getVendorTimezone), never from the page; when it cannot, UNAVAILABLE, never another timezone's figures. `refundsCents` is what refunds made in the period took off the store's credit in the ledger, for every reason.",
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
    // The store's owner alone (the owner, 2026-12-23; AUTH.md §7).
    web: viaVendorSession(["owner"], {
      supplied: ["actor"],
      vendorStatus: "approved_or_inactive",
    }),
    /** `period`: payouts whose own dates overlap it, compared as dates: no day is cut in a timezone. */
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
    /**
     * `period`: the store's own calendar days, midnight to midnight in its timezone. A manager's
     * may only be this week's: from 7 days before the store's today, at most, to its tomorrow, at
     * most; any other is FORBIDDEN.
     */
    input: z.strictObject({ actor: VendorActor, period: Period }),
    /**
     * The Earnings page: what was sold, kept, refunded and paid, and what is still held.
     * `timezone`: the one the days were cut in, so the page can name it. `paidCents` is the
     * payouts' total, so it is left out for a manager, who never sees payouts.
     */
    output: z.object({
      period: Period,
      timezone: Timezone.optional(),
      salesCents: Cents,
      commissionCents: Cents,
      refundsCents: Cents,
      taxCollectedCents: Cents,
      paidCents: Cents.optional(),
      heldCents: Cents,
      inDisputeCents: Cents,
      nextPayout: z.object({ amountCents: Cents, expectedOn: z.iso.date() }).optional(),
    }),
    errors: ["FORBIDDEN"],
    shape: "designed",
    note: "The owner, 2026-12-23: the days are the store's own. The wallet reads the timezone from vendor-service (getVendorTimezone), never from the page; when it cannot, UNAVAILABLE, never another timezone's figures. `refundsCents` is what refunds made in the period took off the store's credit in the ledger, for every reason. A manager may ask for this week alone (from 7 days back at most to tomorrow at most, on the store's calendar); any other period is FORBIDDEN.",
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
      "getDefaultCard",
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
  // D-156 item 2: the Vault link, for agent-orchestrator alone (no link goes to Muse), so not on
  // AgentReadApi, which the MCP connector also binds.
  AgentApi: { boundBy: ["agent-orchestrator"], methods: ["createVaultLink"] },
  UserServiceApi: { boundBy: ["user-service"], methods: ["getBalance", "closeWallet"] },
  SecurePagesApi: {
    boundBy: ["api-gateway"],
    methods: [
      "createTopUpLink",
      "getCheckoutUrl",
      "getPaymentSession",
      "closeWallet",
      "getVault",
      "startCardSetup",
      "setDefaultCard",
      "removeCard",
      "listCards",
    ],
  },
  VendorPortalApi: {
    boundBy: ["api-gateway"],
    methods: [
      "getVendorStatement",
      "listVendorPayouts",
      "getVendorEarnings",
      "createConnectOnboardingLink",
      "getPayoutSetup",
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
