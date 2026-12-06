import { z } from "zod";

import { Fulfilment, ItemRequest } from "../common/domain";
import {
  IsoUtc,
  Locale,
  OrderRef,
  PositiveCents,
  PostalCode,
  Province,
  SummaryHash,
  text,
  Uuid,
} from "../common/primitives";
import { defineTools, MODEL_HINTS } from "./define";

/**
 * The agent's tools (docs/CONTRACTS.md, "Agent tools"). `input` is only what the model supplies.
 * Security rules for every input, checked by test/tools.test.ts:
 * - strict objects, every field required (`.nullable()` where the model may leave it empty);
 * - never a user id, phone, staff id, actor, approval id, PIN, OTP, idempotency key or
 *   correlation id: those come from the verified sender and from code;
 * - no field sets a price or a fee;
 * - the model's arguments are untrusted and are parsed again with this schema before any call.
 */

/** An address as the model reads it from the user's words. Country is always Canada (code adds it). */
const ToolAddress = z.strictObject({
  line1: text(120),
  line2: text(120).nullable(),
  city: text(80),
  province: Province,
  // Strict mode drops the pattern, so the model is told the format (owner, 2026-12-05).
  postalCode: PostalCode.clone().register(MODEL_HINTS, {
    description: "Canadian postal code written like K1A 0B1 (with the space)",
  }),
  notes: text(200).nullable(),
});

const Items = z.array(ItemRequest).min(1).max(30);

/** The reasons the model may give for a handoff (a subset of the event's `HandoffReason`). */
const ToolHandoffReason = z.enum(["user_asked", "clarification_failed", "frustration"]);

const empty = z.strictObject({});

export const AGENT_TOOLS = defineTools({
  get_profile: {
    description: "Get the profile of the person you are talking to: name, language and addresses.",
    calls: ["user-service.getByPhone"],
    guard: "none",
    input: empty,
  },

  save_onboarding_field: {
    description:
      "Save one onboarding answer: the language, the person's name or their home address.",
    calls: ["user-service.setOnboardingStep", "user-service.addAddress"],
    guard: "onboarding_only",
    input: z
      .strictObject({
        field: z.enum(["language", "name", "address"]),
        language: Locale.nullable(),
        name: text(80).nullable(),
        address: ToolAddress.nullable(),
      })
      .refine(
        (args) =>
          (args.field === "language") === (args.language !== null) &&
          (args.field === "name") === (args.name !== null) &&
          (args.field === "address") === (args.address !== null),
        { message: "Fill exactly the field named in `field`, and leave the others null" },
      ),
  },

  send_setup_link: {
    description: "Send the person the secure link where they finish setting up their account.",
    calls: ["auth-security-service.createSecureLink"],
    guard: "onboarding_only",
    input: empty,
  },

  search_products: {
    description: "Search nearby stores for products the person asked for.",
    calls: ["catalogue-quotes-service.searchProducts"],
    guard: "verified_user",
    input: z.strictObject({ query: text(200), fulfilment: Fulfilment.nullable() }),
  },

  search_services: {
    description: "Find tradespeople (plumbers, electricians, handypeople, cleaners) for a job.",
    calls: ["catalogue-quotes-service.searchServices"],
    guard: "verified_user",
    input: z.strictObject({
      need: text(300),
      category: text(60).nullable(),
      /** When the person wants it; null for as soon as possible. */
      at: IsoUtc.nullable(),
      emergency: z.boolean(),
    }),
  },

  get_delivery_quote: {
    description: "Get the delivery fee and arrival time from a store to the person's address.",
    calls: ["delivery-service.quote"],
    guard: "verified_user",
    input: z.strictObject({
      locationId: Uuid,
      /** One of the person's saved addresses; null for their default address. */
      addressId: Uuid.nullable(),
      items: Items,
    }),
  },

  create_order_draft: {
    description: "Start an order draft at one store, priced by the store, to show as a summary.",
    calls: ["order-booking-service.createDraft"],
    guard: "verified_user",
    input: z.strictObject({
      vendorId: Uuid,
      items: Items,
      fulfilment: Fulfilment,
      addressId: Uuid.nullable(),
      deliveryQuoteId: Uuid.nullable(),
    }),
  },

  update_order_draft: {
    description: "Change an order draft; leave a field null to keep it as it is.",
    calls: ["order-booking-service.updateDraft"],
    guard: "verified_user",
    input: z.strictObject({
      draftId: Uuid,
      /** The full new list of items, or null to keep them. */
      items: Items.nullable(),
      fulfilment: Fulfilment.nullable(),
      addressId: Uuid.nullable(),
      deliveryQuoteId: Uuid.nullable(),
    }),
  },

  create_booking_draft: {
    description: "Start a booking draft with a tradesperson for a time slot, to show as a summary.",
    calls: ["order-booking-service.createBookingDraft"],
    guard: "verified_user",
    input: z.strictObject({
      vendorId: Uuid,
      serviceId: Uuid,
      at: IsoUtc,
      addressId: Uuid.nullable(),
      description: text(1000),
      /** An accepted quote this booking follows, if any. */
      quoteId: Uuid.nullable(),
    }),
  },

  request_quote: {
    description: "Ask up to three tradespeople to quote for a job.",
    calls: ["catalogue-quotes-service.createQuoteRequest"],
    guard: "verified_user",
    input: z.strictObject({
      vendorIds: z.array(Uuid).min(1).max(3),
      need: text(1000),
      addressId: Uuid.nullable(),
      preferredAt: IsoUtc.nullable(),
    }),
  },

  confirm_order: {
    description: "Start the PIN or payment step for an order draft the person said YES to.",
    calls: ["order-booking-service.requestConfirmation"],
    guard: "confirmation",
    input: z.strictObject({ draftId: Uuid, summaryHash: SummaryHash }),
  },

  confirm_booking: {
    description: "Start the PIN or payment step for a booking draft the person said YES to.",
    calls: ["order-booking-service.requestBookingConfirmation"],
    guard: "confirmation",
    input: z.strictObject({ draftId: Uuid, summaryHash: SummaryHash }),
  },

  // Going (D-089, D-156): no wallet balance any more; the points balance comes with the points work.
  get_balance: {
    description: "Get the person's wallet balance.",
    calls: ["wallet-payments-service.getBalance"],
    guard: "verified_user",
    input: empty,
  },

  // Going with top-ups (D-089, D-156): replaced by show_vault once agent-orchestrator has moved.
  create_topup_link: {
    description: "Send the person a secure link to add the amount they asked for to their wallet.",
    calls: ["wallet-payments-service.createTopUpLink"],
    guard: "verified_user",
    input: z.strictObject({ amountCents: PositiveCents }),
  },

  /**
   * "Show my Vault" (D-156 item 2): our code texts the `vault` link to the person's own phone; the
   * model gets only a status, never the link (no link ever goes to the model or to Muse).
   */
  show_vault: {
    description:
      "Text the person a secure link to their Vault, where they see, add and remove their saved cards and see their Dovo Points.",
    calls: ["wallet-payments-service.createVaultLink"],
    guard: "verified_user",
    input: empty,
  },

  track: {
    description: "Get the status of one of the person's orders or bookings.",
    calls: ["order-booking-service.getStatus"],
    guard: "own_orders",
    /** null for the person's latest order or booking. */
    input: z.strictObject({ ref: OrderRef.nullable() }),
  },

  cancel: {
    description: "Cancel one of the person's orders or bookings after they confirm the refund.",
    calls: ["order-booking-service.cancel"],
    guard: "own_orders_cancel",
    input: z.strictObject({ ref: OrderRef, reason: text(300).nullable() }),
  },

  switch_fulfilment: {
    description: "Switch an order or draft between delivery and pickup before the store accepts.",
    calls: ["order-booking-service.switchFulfilment"],
    guard: "before_vendor_accepts",
    input: z
      .strictObject({
        draftId: Uuid.nullable(),
        ref: OrderRef.nullable(),
        to: Fulfilment,
      })
      .refine((args) => (args.draftId === null) !== (args.ref === null), {
        message: "Give exactly one of draftId or ref",
      }),
  },

  open_dispute: {
    description: "Open a dispute about a problem with one of the person's orders or bookings.",
    calls: ["reviews-disputes-service.openDispute"],
    guard: "own_orders",
    input: z.strictObject({ ref: OrderRef, description: text(1000) }),
  },

  leave_review: {
    description: "Save the person's rating and comment for a completed order or booking.",
    calls: ["reviews-disputes-service.createReview"],
    guard: "completed_orders",
    input: z.strictObject({
      ref: OrderRef,
      rating: z.int().min(1).max(5),
      comment: text(1000).nullable(),
    }),
  },

  update_address: {
    description: "Add an address for the person, and make it their default if they want.",
    calls: ["user-service.addAddress", "user-service.setDefaultAddress"],
    guard: "verified_user",
    input: z.strictObject({ address: ToolAddress, makeDefault: z.boolean() }),
  },

  set_language: {
    description: "Change the language the person wants to be answered in.",
    calls: ["user-service.updateProfile"],
    guard: "verified_user",
    input: z.strictObject({ language: Locale }),
  },

  handoff_to_human: {
    description: "Hand the conversation to a Hey Dovo staff member.",
    calls: ["event:handoff.requested"],
    guard: "always_allowed",
    input: z.strictObject({ reason: ToolHandoffReason }),
  },
});
