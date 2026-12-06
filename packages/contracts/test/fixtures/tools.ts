import type { z } from "zod";

import type { AGENT_TOOLS } from "../../src/agent-tools/tools";
import { id, sample } from "./sample";
import type { Examples } from "./types";

const address = {
  line1: "88 Queen St E",
  line2: "Unit 1250",
  city: "Toronto",
  province: "ON",
  postalCode: "M5C 1S6",
  notes: null,
} as const;
const items: { productId: string; qty: number }[] = [{ productId: sample.productId, qty: 2 }];
const onboarding = { field: "name", language: null, name: "Francis", address: null } as const;
const draft = {
  vendorId: sample.vendorId,
  items,
  fulfilment: "delivery",
  addressId: sample.addressId,
  deliveryQuoteId: id(50),
} as const;
const booking = {
  vendorId: sample.vendorId,
  serviceId: id(9),
  at: sample.later,
  addressId: null,
  description: "Kitchen sink leaking under the cabinet",
  quoteId: null,
} as const;

/** Valid and invalid examples of every agent tool's arguments. */
export const TOOL_FIXTURES: {
  [Name in keyof typeof AGENT_TOOLS]: Examples<z.input<(typeof AGENT_TOOLS)[Name]["input"]>>;
} = {
  get_profile: {
    valid: [{}],
    invalid: [{ userId: sample.userId }, { phoneE164: sample.phone }],
  },
  save_onboarding_field: {
    valid: [
      onboarding,
      { field: "language", language: "fr", name: null, address: null },
      { field: "address", language: null, name: null, address },
    ],
    invalid: [
      { ...onboarding, name: null },
      { ...onboarding, language: "fr" },
      { field: "name", name: "Francis" },
      { field: "address", language: null, name: null, address: { ...address, country: "CA" } },
      { ...onboarding, userId: sample.userId },
    ],
  },
  show_vault: {
    valid: [{}],
    invalid: [{ userId: sample.userId }, { url: "https://heydovo.com/l/abc123" }],
  },
  send_setup_link: {
    valid: [{}],
    invalid: [{ phone: sample.phone }, { purpose: "pin_reset" }],
  },
  search_products: {
    valid: [
      { query: "garri 2 kg", fulfilment: null },
      { query: "palm oil", fulfilment: "pickup" },
    ],
    invalid: [
      { query: "garri" },
      { query: "", fulfilment: null },
      { query: "x", fulfilment: "drone" },
    ],
  },
  search_services: {
    valid: [
      { need: "leaking sink", category: "plumbing", at: null, emergency: true },
      { need: "deep clean", category: null, at: sample.later, emergency: false },
    ],
    invalid: [
      { need: "leaking sink", category: null, emergency: true },
      { need: "leaking sink", category: null, at: "tonight", emergency: true },
      { need: "leaking sink", category: null, at: null, emergency: "yes" },
    ],
  },
  get_delivery_quote: {
    valid: [{ locationId: sample.locationId, addressId: null, items }],
    invalid: [
      { locationId: sample.locationId, addressId: null, items: [] },
      { locationId: sample.locationId, addressId: null, items, feeCents: 0 },
      { locationId: "mamas-market", addressId: null, items },
    ],
  },
  create_order_draft: {
    valid: [draft, { ...draft, fulfilment: "pickup", addressId: null, deliveryQuoteId: null }],
    invalid: [
      { ...draft, items: [{ productId: sample.productId, qty: 0 }] },
      { ...draft, items: [{ productId: sample.productId, qty: 2, unitPriceCents: 1 }] },
      { ...draft, totalCents: 100 },
      { ...draft, addressId: undefined },
    ],
  },
  update_order_draft: {
    valid: [
      {
        draftId: sample.orderId,
        items: null,
        fulfilment: "pickup",
        addressId: null,
        deliveryQuoteId: null,
      },
      { draftId: sample.orderId, items, fulfilment: null, addressId: null, deliveryQuoteId: null },
    ],
    invalid: [
      { draftId: sample.orderId, items: null },
      {
        draftId: sample.orderId,
        items: null,
        fulfilment: null,
        addressId: null,
        deliveryQuoteId: null,
        deliveryFeeCents: 0,
      },
    ],
  },
  create_booking_draft: {
    valid: [booking, { ...booking, quoteId: id(10), addressId: sample.addressId }],
    invalid: [
      { ...booking, description: "" },
      { ...booking, at: "8:15 pm" },
      { ...booking, calloutFeeCents: 9500 },
    ],
  },
  request_quote: {
    valid: [
      {
        vendorIds: [sample.vendorId],
        need: "Replace a bathroom fan",
        addressId: null,
        preferredAt: null,
      },
    ],
    invalid: [
      { vendorIds: [], need: "Replace a bathroom fan", addressId: null, preferredAt: null },
      {
        vendorIds: [id(11), id(12), id(13), id(14)],
        need: "x",
        addressId: null,
        preferredAt: null,
      },
      { vendorIds: [sample.vendorId], need: "x", addressId: null },
    ],
  },
  confirm_order: {
    valid: [{ draftId: sample.orderId, summaryHash: sample.summaryHash }],
    invalid: [
      { draftId: sample.orderId },
      { draftId: sample.orderId, summaryHash: "abc" },
      { draftId: sample.orderId, summaryHash: sample.summaryHash, pin: "4821" },
      { draftId: sample.orderId, summaryHash: sample.summaryHash, approvalId: sample.approvalId },
    ],
  },
  confirm_booking: {
    valid: [{ draftId: sample.bookingId, summaryHash: sample.summaryHash }],
    invalid: [
      { summaryHash: sample.summaryHash },
      {
        draftId: sample.bookingId,
        summaryHash: sample.summaryHash,
        idempotencyKey: sample.idempotencyKey,
      },
    ],
  },
  get_balance: {
    valid: [{}],
    invalid: [{ userId: sample.userId }, { amountCents: 100 }],
  },
  create_topup_link: {
    valid: [{ amountCents: 5000 }],
    invalid: [
      {},
      { amountCents: 0 },
      { amountCents: 50.5 },
      { amountCents: 5000, userId: sample.userId },
    ],
  },
  track: {
    valid: [{ ref: sample.orderRef }, { ref: null }],
    invalid: [{}, { ref: sample.orderId }, { ref: "4821" }],
  },
  cancel: {
    valid: [
      { ref: sample.orderRef, reason: "Ordered by mistake" },
      { ref: sample.bookingRef, reason: null },
    ],
    invalid: [
      { ref: sample.orderRef },
      { ref: null, reason: null },
      { ref: sample.orderRef, reason: null, refundCents: 3564 },
    ],
  },
  switch_fulfilment: {
    valid: [
      { draftId: sample.orderId, ref: null, to: "pickup" },
      { draftId: null, ref: sample.orderRef, to: "pickup" },
    ],
    invalid: [
      { draftId: null, ref: null, to: "pickup" },
      { draftId: sample.orderId, ref: sample.orderRef, to: "pickup" },
      { draftId: sample.orderId, ref: null, to: "teleport" },
    ],
  },
  open_dispute: {
    valid: [{ ref: sample.orderRef, description: "The palm oil bottle arrived broken" }],
    invalid: [{ ref: sample.orderRef }, { ref: sample.orderRef, description: "x".repeat(1001) }],
  },
  leave_review: {
    valid: [
      { ref: sample.orderRef, rating: 5, comment: "Fast and friendly" },
      { ref: sample.bookingRef, rating: 1, comment: null },
    ],
    invalid: [
      { ref: sample.orderRef, rating: 6, comment: null },
      { ref: sample.orderRef, rating: 4.5, comment: null },
      { ref: sample.orderRef, rating: 4 },
    ],
  },
  update_address: {
    valid: [
      { address, makeDefault: true },
      { address: { ...address, line2: null }, makeDefault: false },
    ],
    invalid: [
      { address },
      { address: { ...address, postalCode: "90210" }, makeDefault: true },
      { address: { ...address, line2: undefined }, makeDefault: true },
    ],
  },
  set_language: {
    valid: [{ language: "en" }, { language: "fr" }],
    invalid: [{ language: "es" }, {}],
  },
  handoff_to_human: {
    valid: [{ reason: "user_asked" }, { reason: "frustration" }],
    invalid: [{}, { reason: "tool_limit" }, { reason: "user_asked", staffId: sample.staffId }],
  },
};
