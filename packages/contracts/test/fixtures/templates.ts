import type { z } from "zod";

import type { TEMPLATES } from "../../src/templates";
import type { Examples } from "./types";

const LINK = "https://heydovo.com/l/Zq3v8Kp2LmN4rT6wY9bX1cD5fG7hJ0kAeSuVxBtQoMi";
const TRACK = "https://heydovo.com/t/D4821";
const HTTP_LINK = "http://heydovo.com/l/Zq3v8Kp2LmN4rT6wY9bX1cD5fG7hJ0kAeSuVxBtQoMi";

const cardPay = { kind: "card", brand: "Visa", last4: "4242" } as const;
const linkPay = { kind: "link" } as const;

/** Valid and invalid examples of every template's variables. */
export const TEMPLATE_FIXTURES: {
  [Key in keyof typeof TEMPLATES]: Examples<z.input<(typeof TEMPLATES)[Key]["vars"]>>;
} = {
  // --- Customer ---------------------------------------------------------------------------------
  "summary.product": {
    valid: [
      {
        vendorName: "Mama's Market",
        items: [
          { name: "Garri 2 kg", qty: 2, unitPriceCents: 899 },
          { name: "Palm Oil 1 L", qty: 1, unitPriceCents: 749 },
        ],
        fulfilment: { kind: "delivery", feeCents: 650, eta: "about 45 min" },
        serviceFeeCents: 250,
        taxCents: 117,
        totalCents: 3564,
        payment: cardPay,
      },
      {
        vendorName: "Mama's Market",
        items: [{ name: "Egusi 500 g", qty: 1, unitPriceCents: 1299 }],
        fulfilment: { kind: "pickup", address: "88 Queen St E", ready: "in about 20 min" },
        serviceFeeCents: 250,
        taxCents: 0,
        totalCents: 1549,
        payment: { kind: "link" },
      },
      {
        vendorName: "Kumasi Foods",
        items: [{ name: "Yam", qty: 3, unitPriceCents: 1100 }],
        fulfilment: { kind: "delivery", feeCents: 700, eta: "about 1 h" },
        serviceFeeCents: 250,
        taxCents: 160,
        totalCents: 4410,
        payment: linkPay,
        pointsCents: 500,
      },
    ],
    invalid: [
      {
        vendorName: "Mama's Market",
        items: [],
        fulfilment: { kind: "delivery", feeCents: 650, eta: "about 45 min" },
        serviceFeeCents: 250,
        taxCents: 117,
        totalCents: 3564,
        payment: cardPay,
      },
      {
        vendorName: "Mama's Market",
        items: [{ name: "Garri", qty: 1, unitPriceCents: 8.99 }],
        fulfilment: { kind: "delivery", feeCents: 650, eta: "about 45 min" },
        serviceFeeCents: 250,
        taxCents: 117,
        totalCents: 3564,
        payment: cardPay,
      },
      {
        vendorName: "Mama's Market",
        items: [{ name: "Garri", qty: 1, unitPriceCents: 899 }],
        fulfilment: { kind: "drone", eta: "now" },
        serviceFeeCents: 250,
        taxCents: 117,
        totalCents: 3564,
        payment: cardPay,
      },
    ],
  },
  "summary.booking": {
    valid: [
      {
        vendorName: "FixRight Plumbing",
        service: "Leaking kitchen sink",
        slot: "tonight, arriving 8:15 pm",
        calloutFeeCents: 9500,
        serviceFeeCents: 250,
        taxCents: 1268,
        totalCents: 11018,
        payment: cardPay,
      },
    ],
    invalid: [
      {
        vendorName: "FixRight Plumbing",
        service: "Leaking kitchen sink",
        slot: "tonight",
        calloutFeeCents: -1,
        serviceFeeCents: 250,
        taxCents: 0,
        totalCents: 249,
        payment: cardPay,
      },
      {
        vendorName: "FixRight Plumbing",
        service: "",
        slot: "tonight",
        calloutFeeCents: 9500,
        serviceFeeCents: 250,
        taxCents: 0,
        totalCents: 9750,
        payment: { kind: "cash" },
      },
    ],
  },
  "confirm.pin_link": {
    valid: [{ url: LINK, amountCents: 3564, expiresMinutes: 10 }],
    invalid: [
      { url: HTTP_LINK, amountCents: 3564, expiresMinutes: 10 },
      { url: LINK, amountCents: 0, expiresMinutes: 10 },
    ],
  },
  "confirm.pay_link": {
    valid: [
      {
        url: "https://checkout.stripe.com/c/pay/cs_test_a1",
        amountCents: 2710,
        expiresMinutes: 30,
      },
    ],
    invalid: [
      { url: "javascript:alert(1)", amountCents: 2710, expiresMinutes: 30 },
      { url: LINK, amountCents: 2710, expiresMinutes: 0 },
    ],
  },
  "order.confirmed": {
    valid: [
      { ref: "D4821", vendorName: "Mama's Market", fulfilment: "delivery" },
      { ref: "P5520", vendorName: "Mama's Market", fulfilment: "pickup" },
    ],
    invalid: [
      { ref: "4821", vendorName: "Mama's Market", fulfilment: "delivery" },
      { ref: "D4821", vendorName: "Mama's Market", fulfilment: "booking" },
    ],
  },
  "order.accepted": {
    valid: [
      {
        ref: "D4821",
        vendorName: "Mama's Market",
        fulfilment: "delivery",
        ready: "in about 20 min",
      },
      { ref: "P5520", vendorName: "Mama's Market", fulfilment: "pickup", ready: "by 6:30 pm" },
    ],
    invalid: [
      { ref: "D4821", vendorName: "Mama's Market", fulfilment: "delivery" },
      { ref: "D4821", vendorName: "", fulfilment: "pickup", ready: "soon" },
    ],
  },
  "order.ready_pickup": {
    valid: [
      {
        ref: "P5520",
        vendorName: "Mama's Market",
        address: "88 Queen St E",
        openUntil: "9 pm",
        holdUntil: "8:30 pm",
        pickupCode: "K7P2QX",
        mapUrl: "https://maps.google.com/?q=88+Queen+St+E",
      },
      {
        ref: "P5520",
        vendorName: "Mama's Market",
        address: "88 Queen St E",
        holdUntil: "8:30 pm",
        pickupCode: "K7P2QX",
      },
    ],
    invalid: [
      {
        ref: "P5520",
        vendorName: "Mama's Market",
        address: "88 Queen St E",
        holdUntil: "8:30 pm",
        pickupCode: "K0P1QX",
      },
      {
        ref: "P5520",
        vendorName: "Mama's Market",
        address: "88 Queen St E",
        holdUntil: "8:30 pm",
        pickupCode: "K7P2QX",
        mapUrl: "http://maps.google.com",
      },
    ],
  },
  "delivery.picked_up": {
    valid: [{ ref: "D4821", eta: "around 6:45 pm", trackUrl: TRACK }],
    invalid: [
      { ref: "D4821", eta: "around 6:45 pm", trackUrl: "http://heydovo.com/t/D4821" },
      { ref: "D4821", trackUrl: TRACK },
    ],
  },
  "delivery.arriving": {
    valid: [{ ref: "D4821", minutes: 5 }],
    invalid: [
      { ref: "D4821", minutes: 0 },
      { ref: "D4821", minutes: 2.5 },
    ],
  },
  "order.delivered": {
    valid: [{ ref: "D4821" }],
    invalid: [{ ref: "X4821" }, { ref: "D4821", extra: true }],
  },
  "booking.confirmed": {
    valid: [
      {
        ref: "B4821",
        vendorName: "FixRight Plumbing",
        service: "Leak repair",
        slot: "Sat, Dec 6, 2:00 p.m.–4:00 p.m.",
      },
    ],
    invalid: [
      { ref: "D4821x", vendorName: "FixRight Plumbing", service: "Leak repair", slot: "Sat" },
      { ref: "B4821", vendorName: "FixRight Plumbing", slot: "Sat, Dec 6, 2:00 p.m.–4:00 p.m." },
      {
        ref: "B4821",
        vendorName: "FixRight Plumbing",
        service: "Leak repair",
        slot: "Sat, Dec 6",
        totalCents: 11470,
      },
    ],
  },
  "booking.on_the_way": {
    valid: [
      { ref: "B4821", vendorName: "FixRight Plumbing", eta: "around 8:15 pm" },
      { ref: "B4821", vendorName: "FixRight Plumbing", eta: "around 8:15 pm", trackUrl: LINK },
    ],
    invalid: [
      { ref: "B4821", vendorName: "FixRight Plumbing", eta: "around 8:15 pm", trackUrl: HTTP_LINK },
      { ref: "B4821", vendorName: "FixRight Plumbing" },
      { ref: "B48", vendorName: "FixRight Plumbing", eta: "around 8:15 pm" },
    ],
  },
  "booking.started": {
    valid: [{ ref: "B4821", vendorName: "FixRight Plumbing" }],
    invalid: [{ ref: "B4821" }, { ref: "D48", vendorName: "FixRight Plumbing" }],
  },
  "booking.final_quote": {
    valid: [
      // Higher, on a saved card: the PIN on the page.
      {
        ref: "B4821",
        vendorName: "FixRight Plumbing",
        work: "Replace the sink trap and supply line",
        priceCents: 18000,
        taxCents: 2373,
        serviceFeeCents: 250,
        totalCents: 20623,
        approvedCents: 11017,
        payment: cardPay,
        revised: false,
        url: "https://heydovo.com/l/AAAAAAAAAAAAAAAA",
      },
      // Within what was approved, a revised price, paid by link.
      {
        ref: "B4821",
        vendorName: "FixRight Plumbing",
        work: "Replace the sink trap",
        priceCents: 9000,
        taxCents: 1203,
        serviceFeeCents: 250,
        totalCents: 10453,
        approvedCents: 11017,
        payment: linkPay,
        revised: true,
        url: "https://heydovo.com/l/AAAAAAAAAAAAAAAA",
      },
    ],
    invalid: [
      // A total that does not add up.
      {
        ref: "B4821",
        vendorName: "FixRight Plumbing",
        work: "Replace the sink trap",
        priceCents: 9000,
        taxCents: 1203,
        serviceFeeCents: 250,
        totalCents: 10170,
        approvedCents: 11017,
        payment: cardPay,
        revised: false,
        url: "https://heydovo.com/l/AAAAAAAAAAAAAAAA",
      },
      // No page.
      {
        ref: "B4821",
        vendorName: "FixRight Plumbing",
        work: "Replace the sink trap",
        priceCents: 9000,
        taxCents: 1203,
        serviceFeeCents: 250,
        totalCents: 10453,
        approvedCents: 11017,
        payment: cardPay,
        revised: false,
      },
    ],
  },
  "booking.done": {
    valid: [
      {
        ref: "B4821",
        vendorName: "FixRight Plumbing",
        chargedCents: 20623,
        payment: cardPay,
        calloutOnly: false,
      },
      {
        ref: "B4821",
        vendorName: "FixRight Plumbing",
        chargedCents: 11017,
        payment: linkPay,
        calloutOnly: true,
      },
    ],
    invalid: [
      {
        ref: "B4821",
        vendorName: "FixRight Plumbing",
        chargedCents: 0,
        payment: cardPay,
        calloutOnly: false,
      },
      { ref: "B4821", vendorName: "FixRight Plumbing", chargedCents: 100, payment: cardPay },
    ],
  },
  "order.cancelled": {
    valid: [
      { ref: "D4821", reason: "customer", refundCents: 3564, refundTo: "wallet" },
      { ref: "D4821", reason: "vendor_declined", refundCents: 3564, refundTo: "card" },
      { ref: "B4821", reason: "unclaimed", refundCents: 0, refundTo: "wallet" },
      { ref: "P5520", reason: "not_ready", refundCents: 3447, refundTo: "card" },
    ],
    invalid: [
      { ref: "D4821", reason: "bored", refundCents: 3564, refundTo: "wallet" },
      { ref: "D4821", reason: "customer", refundCents: 3564, refundTo: "cash" },
    ],
  },
  "refund.issued": {
    valid: [
      { ref: "D4821", amountCents: 899, refundTo: "wallet" },
      { ref: "D4821", amountCents: 899, refundTo: "card" },
    ],
    invalid: [
      { ref: "D4821", amountCents: 0, refundTo: "wallet" },
      { ref: "D4821", amountCents: "8.99", refundTo: "card" },
    ],
  },
  "payment.failed": {
    valid: [{ ref: "D4821" }, { ref: "P4821" }],
    invalid: [{ ref: "4821" }, { ref: "B4821" }, { ref: "D4821", amountCents: 899 }],
  },
  "wallet.low_balance": {
    valid: [{ balanceCents: 420 }, { balanceCents: 0 }],
    invalid: [{ balanceCents: -1 }, { balanceCents: 4.2 }],
  },
  "pin.locked": {
    valid: [{ resetUrl: LINK, expiresMinutes: 30 }],
    invalid: [
      { resetUrl: HTTP_LINK, expiresMinutes: 30 },
      { resetUrl: LINK, expiresMinutes: 30, pin: "4821" },
    ],
  },
  "pin.reset_hold": {
    valid: [{ capCents: 5000, until: "3:42 pm tomorrow" }],
    invalid: [
      { capCents: 0, until: "3:42 pm tomorrow" },
      { capCents: 5000, until: "" },
    ],
  },
  "cancel.confirm": {
    valid: [
      // First: a paid cancellation, so the generic link checks have a link to vary.
      { ref: "D4821", refundCents: 3014, paidCents: 3564, refundTo: "card", cancelUrl: LINK },
      { ref: "D4821", refundCents: 3564, paidCents: 3564, refundTo: "wallet" },
      { ref: "D4821", refundCents: 3014, paidCents: 3564, refundTo: "wallet", cancelUrl: LINK },
      { ref: "D4821", refundCents: 0, paidCents: 3564, refundTo: "card", cancelUrl: LINK },
      {
        ref: "B4821",
        refundCents: 0,
        paidCents: 10150,
        refundTo: "card",
        cancelUrl: LINK,
        booking: true,
      },
    ],
    invalid: [
      { ref: "D4821", refundCents: 4000, paidCents: 3564, refundTo: "wallet" },
      { ref: "D4821", refundCents: 3014, paidCents: 3564, refundTo: "wallet" },
      { ref: "D4821", refundCents: 3564, paidCents: 3564, refundTo: "wallet", cancelUrl: LINK },
      { ref: "D4821", refundCents: 3014, paidCents: 3564, refundTo: "card", cancelUrl: HTTP_LINK },
      {
        ref: "D4821",
        refundCents: 3014,
        paidCents: 3564,
        refundTo: "card",
        cancelUrl: LINK,
        code: "4F9",
      },
    ],
  },
  "secret.exposed_warning": {
    valid: [
      { kind: "pin", resetUrl: LINK },
      { kind: "pin" },
      { kind: "card" },
      { kind: "card", onCall: true },
    ],
    invalid: [
      { kind: "otp" },
      { kind: "pin", resetUrl: HTTP_LINK },
      { kind: "card", onCall: "yes" },
    ],
  },
  "secret.otp_in_chat": {
    valid: [{}],
    invalid: [{ code: "482193" }, null],
  },
  "secret.reminder": {
    valid: [{}, { setupUrl: LINK }, { changePinUrl: LINK }, { changePinLater: true }],
    invalid: [
      { pin: "4821" },
      "text",
      { setupUrl: HTTP_LINK },
      { changePinUrl: HTTP_LINK },
      { changePinLater: "yes" },
    ],
  },
  "secret.number_hidden": {
    valid: [{}, { changePinUrl: LINK }, { changePinLater: true }],
    invalid: [{ number: "1250" }, [], { changePinUrl: HTTP_LINK }, { changePinLater: 1 }],
  },
  "emergency.safety_first": {
    valid: [
      { hazard: "gas" },
      { hazard: "fire" },
      { hazard: "electrical" },
      { hazard: "carbon_monoxide" },
    ],
    invalid: [{ hazard: "flood" }, {}],
  },
  "handoff.started": {
    valid: [{}, { wait: "within 10 min" }],
    invalid: [{ wait: "" }, { wait: "x".repeat(41) }],
  },
  "handoff.ended": {
    valid: [{}],
    invalid: [{ wait: "soon" }, null],
  },
  "error.generic": {
    valid: [{}],
    invalid: [{ detail: "stack trace" }, 42],
  },
  "security.was_this_you": {
    valid: [
      { event: "pin_reset", at: "a minute ago", notMeUrl: LINK },
      { event: "new_device", at: "at 3:42 pm", notMeUrl: LINK },
      { event: "number_change", at: "at 3:42 pm", notMeUrl: LINK },
      { event: "unusual_payment", at: "a minute ago", notMeUrl: LINK },
    ],
    invalid: [
      { event: "pin_reset", at: "a minute ago", code: "4F9", notMeUrl: LINK },
      { event: "password_reset", at: "a minute ago", notMeUrl: LINK },
      { event: "pin_reset", at: "a minute ago" },
      { event: "pin_reset", at: "a minute ago", notMeUrl: HTTP_LINK },
    ],
  },
  "security.frozen": {
    valid: [{ unfreezeUrl: LINK }],
    invalid: [{ unfreezeUrl: HTTP_LINK }, { notMeUrl: LINK }, {}],
  },
  "security.unfrozen": {
    valid: [{ notMeUrl: LINK }],
    invalid: [{ code: "7K3", notMeUrl: LINK }, { notMeUrl: HTTP_LINK }, {}],
  },
  "security.not_me_link": {
    valid: [{ notMeUrl: LINK }],
    invalid: [{ notMeUrl: HTTP_LINK }, { notMeUrl: LINK, reason: "x" }],
  },
  "muse.linked": {
    valid: [{ clientName: "Meta Muse", capCents: 5000, until: "3:42 pm tomorrow", notMeUrl: LINK }],
    invalid: [
      {
        clientName: "Meta Muse",
        capCents: 5000,
        until: "3:42 pm tomorrow",
        code: "R2D",
        notMeUrl: LINK,
      },
      { clientName: "Meta Muse", capCents: 5000, until: "3:42 pm tomorrow" },
      { clientName: "", capCents: 5000, until: "3:42 pm tomorrow", notMeUrl: LINK },
    ],
  },
  "muse.unlinked": {
    valid: [{ clientName: "Meta Muse" }],
    invalid: [
      {},
      { clientName: "" },
      { clientName: "Muse evil.ca" },
      { clientName: "Meta Muse", url: LINK },
    ],
  },
  "muse.link_sent": {
    valid: [
      { clientName: "Meta Muse", purpose: "order", ref: "D4821", url: LINK, expiresMinutes: 10 },
      { clientName: "Meta Muse", purpose: "link", url: LINK, expiresMinutes: 30 },
      { clientName: "Meta Muse", purpose: "topup", url: LINK, expiresMinutes: 30 },
      { clientName: "Meta Muse", purpose: "booking", ref: "B4821", url: LINK, expiresMinutes: 10 },
      { clientName: "Meta Muse", purpose: "cancel", ref: "D4821", url: LINK, expiresMinutes: 30 },
    ],
    invalid: [
      { clientName: "Meta Muse", purpose: "refund", url: LINK, expiresMinutes: 10 },
      { clientName: "Meta Muse", purpose: "order", url: HTTP_LINK, expiresMinutes: 10 },
    ],
  },
  "delivery.short_delay": {
    valid: [{ ref: "D4821" }],
    invalid: [{ ref: "d4821" }, {}],
  },
  "delivery.no_courier": {
    valid: [
      {
        ref: "D4821",
        vendorName: "Mama's Market",
        pickupRefundCents: 734,
        cancelRefundCents: 3447,
        hoursLeft: 2,
      },
      {
        ref: "D4821",
        vendorName: "Mama's Market",
        pickupRefundCents: 0,
        cancelRefundCents: 3447,
        hoursLeft: 1,
      },
    ],
    invalid: [
      {
        ref: "D4821",
        vendorName: "Mama's Market",
        pickupRefundCents: 734,
        cancelRefundCents: 3447,
      },
      {
        ref: "D4821",
        vendorName: "Mama's Market",
        pickupRefundCents: 734,
        cancelRefundCents: 3447,
        hoursLeft: -1,
      },
      {
        ref: "D4821",
        vendorName: "Mama's Market",
        pickupRefundCents: 7.34,
        cancelRefundCents: 3447,
        hoursLeft: 2,
      },
    ],
  },
  "marketing.footer_stop": {
    valid: [{}],
    invalid: [{ keyword: "STOP" }, null],
  },
  "messaging.start_confirmed": {
    valid: [{}],
    invalid: [{ keyword: "START" }, null],
  },
  "messaging.help": {
    valid: [{}],
    invalid: [{ keyword: "HELP" }, null],
  },
  "onboarding.welcome": {
    valid: [{}],
    invalid: [{ name: "Ada" }, null],
  },
  "onboarding.ask_name": {
    valid: [{ forDelivery: true }, { forDelivery: false }],
    invalid: [{}, { forDelivery: "yes" }],
  },
  "onboarding.not_served": {
    valid: [{}],
    invalid: [{ city: "Iqaluit" }, null],
  },
  "onboarding.setup_link": {
    valid: [{ url: "https://heydovo.com/l/abc123" }],
    invalid: [{}, { url: "http://heydovo.com/l/abc123" }],
  },
  "onboarding.vault_offer": {
    valid: [{}],
    invalid: [{ url: "https://heydovo.com/l/abc123" }, null],
  },
  "vault.link": {
    valid: [{ url: LINK, expiresMinutes: 15 }],
    invalid: [
      { url: HTTP_LINK, expiresMinutes: 15 },
      { url: LINK, expiresMinutes: 0 },
      { url: LINK },
    ],
  },

  // --- Vendor -----------------------------------------------------------------------------------
  "vendor.new_order": {
    valid: [
      {
        ref: "D4821",
        items: "Garri 2 kg x2, Palm Oil 1 L",
        subtotalCents: 2547,
        fulfilment: "delivery",
        acceptMinutes: 10,
      },
      {
        ref: "P5520",
        items: "Egusi 500 g",
        subtotalCents: 1299,
        fulfilment: "pickup",
        acceptMinutes: 10,
      },
    ],
    invalid: [
      { ref: "D4821", items: "", subtotalCents: 2547, fulfilment: "delivery", acceptMinutes: 10 },
      {
        ref: "D4821",
        items: "Garri",
        subtotalCents: 2547,
        fulfilment: "delivery",
        acceptMinutes: 10,
        code: "4F9",
      },
      { ref: "D4821", items: "Garri", subtotalCents: 0, fulfilment: "pickup", acceptMinutes: 10 },
    ],
  },
  "vendor.new_booking": {
    valid: [
      {
        ref: "B4821",
        service: "Leaking kitchen sink",
        slot: "tonight 8:15 pm",
        area: "Riverdale",
        calloutCents: 9500,
        acceptMinutes: 10,
      },
      {
        ref: "B5102",
        service: "Install a ceiling light",
        slot: "Friday 4 to 6 pm",
        area: "Leslieville",
        calloutCents: 0,
        acceptMinutes: 15,
      },
    ],
    invalid: [
      {
        ref: "B4821",
        service: "Leaking kitchen sink",
        slot: "tonight 8:15 pm",
        area: "Riverdale",
        calloutCents: 9500,
        acceptMinutes: 10,
        code: "7K3",
      },
      {
        ref: "B4821",
        service: "Leaking kitchen sink",
        slot: "tonight 8:15 pm",
        calloutCents: 9500,
        acceptMinutes: 10,
      },
      {
        ref: "B4821",
        service: "Leaking kitchen sink",
        slot: "tonight 8:15 pm",
        area: "Riverdale",
        calloutCents: 9500,
        acceptMinutes: 0,
      },
    ],
  },
  "vendor.order_reminder": {
    valid: [{ ref: "D4821", minutesLeft: 5 }],
    invalid: [
      { ref: "D4821", minutesLeft: 0 },
      { ref: "D4821", minutesLeft: 5, code: "9C4" },
    ],
  },
  "vendor.accepted_ready_prompt": {
    valid: [
      { ref: "D4821", readyBy: "6:40 pm", readyUrl: LINK },
      { ref: "D4821", readyUrl: LINK },
      { ref: "P5520", readyBy: "6:40 pm" },
      { ref: "P5520" },
    ],
    invalid: [
      { ref: "D4821", code: "4F9" },
      { ref: "D4821", readyUrl: HTTP_LINK },
      { readyUrl: LINK },
      { ref: "D4821", readyBy: "" },
    ],
  },
  "vendor.already_done": {
    valid: [
      { ref: "D4821", action: "accepted", by: "Ama", at: "3:42 pm" },
      { ref: "D4821", action: "marked_ready", at: "3:58 pm" },
    ],
    invalid: [
      { ref: "D4821", action: "eaten", at: "3:42 pm" },
      { ref: "D4821", action: "accepted" },
    ],
  },
  "vendor.late_reply": {
    valid: [
      { ref: "D4821", reason: "not_accepted", at: "3:50 pm" },
      { ref: "D4821", reason: "customer_cancelled", at: "3:50 pm" },
    ],
    invalid: [
      { ref: "D4821", reason: "late", at: "3:50 pm" },
      { ref: "D4821", reason: "not_accepted" },
    ],
  },
  "vendor.order_cancelled": {
    valid: [
      { ref: "D4821", reason: "customer" },
      { ref: "B4821", reason: "support" },
    ],
    invalid: [{ ref: "D4821", reason: "weather" }, { reason: "customer" }],
  },
  "vendor.pause_confirm": {
    valid: [{ storeName: "Mama's Market", pauseUrl: LINK }],
    invalid: [
      { storeName: "Mama's Market" },
      { storeName: "", pauseUrl: LINK },
      { storeName: "Mama's Market", pauseUrl: HTTP_LINK },
      { storeName: "Mama's Market", pauseUrl: LINK, code: "9C4" },
    ],
  },
  "vendor.paused": {
    valid: [
      { storeName: "Mama's Market", by: "Ama", at: "3:42 pm", notMeUrl: LINK },
      { storeName: "Mama's Market", at: "3:42 pm", notMeUrl: LINK },
    ],
    invalid: [
      { storeName: "Mama's Market", at: "3:42 pm", notMeUrl: HTTP_LINK },
      { storeName: "Mama's Market", at: "3:42 pm" },
      { storeName: "Mama's Market", at: "3:42 pm", notMeUrl: LINK, code: "R2D" },
    ],
  },
  "vendor.resumed": {
    valid: [{ storeName: "Mama's Market", by: "Ama", at: "4:10 pm", notMeUrl: LINK }],
    invalid: [
      { storeName: "Mama's Market", at: "4:10 pm", notMeUrl: HTTP_LINK },
      { storeName: "Mama's Market", at: "4:10 pm", notMeUrl: LINK, code: "R2D" },
    ],
  },
  "vendor.stepup_code_required": {
    valid: [{ until: "4:15 pm", notMeUrl: LINK }],
    invalid: [
      { until: "4:15 pm", notMeUrl: HTTP_LINK },
      { notMeUrl: LINK },
      { until: "4:15 pm", notMeUrl: LINK, code: "4F9" },
    ],
  },
  "vendor.help": {
    valid: [{}],
    invalid: [{ storeName: "Mama's Market" }, null],
  },
  "vendor.which_do_you_mean": {
    valid: [
      { word: "yes", vendorRef: "D4821" },
      { word: "no", vendorRef: "D4821" },
    ],
    invalid: [
      { word: "maybe", vendorRef: "D4821" },
      { word: "yes", vendorRef: "4821" },
    ],
  },
  "vendor.payout_sent": {
    valid: [
      { amountCents: 128449, period: "Nov 17 to 23", arrivesBy: "Dec 2" },
      { amountCents: 2547, period: "Nov 17 to 23" },
    ],
    invalid: [
      { amountCents: 0, period: "Nov 17 to 23" },
      { amountCents: 128449, period: "x".repeat(41) },
    ],
  },
  "vendor.document_expiring": {
    valid: [
      { documentKind: "insurance_liability", expiresOn: "Dec 15" },
      { documentKind: "licence_plumbing", expiresOn: "Jan 3" },
      { documentKind: "professional_licence", expiresOn: "Feb 9" },
    ],
    invalid: [
      { documentKind: "passport", expiresOn: "Dec 15" },
      { documentKind: "id", expiresOn: "" },
    ],
  },
};
