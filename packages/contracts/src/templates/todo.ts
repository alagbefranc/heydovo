/**
 * Message keys the flows need that have no text yet. Each is written at the build step that sends
 * it (docs/BUILD_PLAN.md), then moves into `customer.ts` or `vendor.ts`.
 */
export interface TemplateTodo {
  key: string;
  audience: "customer" | "vendor";
  /** The build step that sends it. */
  step: number;
  why: string;
}

export const TEMPLATE_TODO: readonly TemplateTodo[] = [
  // --- Customer -------------------------------------------------------------------------------
  {
    key: "otp.code",
    audience: "customer",
    step: 6,
    why: "auth-security texts the one-time code (§9); also used for vendor staff phones and Muse linking.",
  },
  {
    key: "onboarding.welcome",
    audience: "customer",
    step: 16,
    why: "First reply to a new number: who Dovo is (an AI assistant) and the language choice (§10, LANGUAGE).",
  },
  {
    key: "onboarding.ask_name",
    audience: "customer",
    step: 16,
    why: "Onboarding NAME step (§10).",
  },
  {
    key: "onboarding.ask_address",
    audience: "customer",
    step: 16,
    why: "Onboarding ADDRESS step, with the WhatsApp location request (§10, CONVERSATION 'Channel rendering').",
  },
  {
    key: "onboarding.not_served",
    audience: "customer",
    step: 16,
    why: "Address outside the served area: offer the waitlist (§10).",
  },
  {
    key: "onboarding.setup_link",
    audience: "customer",
    step: 16,
    why: "SETUP_LINK_SENT: the secure setup link (OTP, terms, PIN) (§10).",
  },
  {
    key: "onboarding.reminder",
    audience: "customer",
    step: 16,
    why: "The single reminder after 24 h of unfinished onboarding (§10).",
  },
  {
    key: "onboarding.wallet_offer",
    audience: "customer",
    step: 16,
    why: "WALLET_OFFERED step with a top-up link (§10).",
  },
  {
    key: "wallet.topup_link",
    audience: "customer",
    step: 16,
    why: "create_topup_link sends a secure top-up link; wallet.low_balance tells the user to ask for one.",
  },
  {
    key: "wallet.balance",
    audience: "customer",
    step: 16,
    why: "Answer to the BALANCE / SOLDE shortcut (CONVERSATION core rule 4).",
  },
  {
    key: "booking.confirmed",
    audience: "customer",
    step: 13,
    why: "Booking confirmed after PIN or payment; order.confirmed covers products only.",
  },
  {
    key: "booking.started",
    audience: "customer",
    step: 13,
    why: "Trades proactive update 'started' (CONVERSATION core rule 5).",
  },
  {
    key: "booking.done",
    audience: "customer",
    step: 13,
    why: "Trades proactive update 'done' (CONVERSATION §8).",
  },
  {
    key: "booking.reminder",
    audience: "customer",
    step: 17,
    why: "messaging-gateway lists the UTILITY template booking_reminder; no key sends it yet.",
  },
  {
    key: "order.substitution_offer",
    audience: "customer",
    step: 13,
    why: "Out of stock after confirmation: the vendor's substitute, asked naturally (CONVERSATION §1.8, order.substitution_proposed).",
  },
  {
    key: "order.vendor_declined",
    audience: "customer",
    step: 13,
    why: "Vendor declined or did not accept in time: apology, automatic refund and the next-best vendor as a new summary (CONVERSATION §1.8, §8).",
  },
  {
    key: "task.working_on_it",
    audience: "customer",
    step: 16,
    why: "Background task acknowledgement: what Dovo is doing and that it will come back on its own (CONVERSATION §1.4).",
  },
  {
    key: "order.unclaimed_reminder",
    audience: "customer",
    step: 13,
    why: "The one reminder before READY_FOR_PICKUP becomes UNCLAIMED (§5).",
  },
  {
    key: "delivery.failed",
    audience: "customer",
    step: 13,
    why: "Courier failure: apologise, then rebook or refund per policy (CONVERSATION 'Edge cases', DELIVERY_FAILED).",
  },
  {
    key: "delivery.over_cap_offer",
    audience: "customer",
    step: 13,
    why: "The courier now costs more than the cap: ask naturally, no command words (D-022). The customer pays only the part above the cap (under $1 the platform absorbs it instead). Choices: pay the extra (a new summary), pick it up instead, or cancel, with a reply time. WhatsApp UTILITY.",
  },
  {
    key: "delivery.pickup_offer",
    audience: "customer",
    step: 13,
    why: "No courier available at booking (Uber Direct down or no coverage): offer pickup with the delivery fee refunded (ARCHITECTURE, Failure handling).",
  },
  {
    key: "review.request",
    audience: "customer",
    step: 15,
    why: "messaging-gateway lists the UTILITY template review_request; leave_review needs a prompt.",
  },
  {
    key: "dispute.update",
    audience: "customer",
    step: 15,
    why: "open_dispute and dispute.* events need customer updates.",
  },
  {
    key: "muse.unlinked",
    audience: "customer",
    step: 22,
    why: "Confirmation after the owner texts UNLINK or unlinks a client on the clients page (§24).",
  },
  {
    key: "vendor.block_lifted",
    audience: "vendor",
    step: 19,
    why: "§18: the owner is told by text when staff lift a block; security.unfrozen covers customers, staff-phone and command-lock lifts have no key.",
  },
  {
    key: "messaging.stop_confirmed",
    audience: "customer",
    step: 8,
    why: "Reply to STOP / ARRÊT (opt-out) handled in messaging-gateway.",
  },
  {
    key: "messaging.start_confirmed",
    audience: "customer",
    step: 8,
    why: "Reply to START / REPRENDRE (opt-in) handled in messaging-gateway.",
  },
  {
    key: "messaging.help",
    audience: "customer",
    step: 8,
    why: "Carrier-required reply to HELP / AIDE handled in messaging-gateway before the agent.",
  },
  {
    key: "wallet.closed",
    audience: "customer",
    step: 12,
    why: "closeWallet / wallet.closed: the refunded amount and any remainder.",
  },
  {
    key: "privacy.erasure_done",
    audience: "customer",
    step: 7,
    why: "Confirmation that the account was deleted or anonymised (§22).",
  },
  // --- Vendor ---------------------------------------------------------------------------------
  {
    key: "vendor.decline_reasons",
    audience: "vendor",
    step: 17,
    why: "After a Decline tap, the reason list Out of stock / Too busy / Closing soon / Other (§17, WhatsApp).",
  },
  {
    key: "vendor.declined_done",
    audience: "vendor",
    step: 16,
    why: "Every command is answered: confirmation of a decline (§14).",
  },
  {
    key: "vendor.ready_done",
    audience: "vendor",
    step: 16,
    why: "Answer to READY: 'D4821 is marked ready. A courier is on the way.' (CONVERSATION sample).",
  },
  {
    key: "vendor.picked_done",
    audience: "vendor",
    step: 16,
    why: "Answer to PICKED with a right pickup code (§14).",
  },
  {
    key: "vendor.pickup_code_wrong",
    audience: "vendor",
    step: 16,
    why: "Wrong pickup code, and PICKED off for that order after 5 (§17).",
  },
  {
    key: "vendor.reprompt_limit",
    audience: "vendor",
    step: 16,
    why: "After 3 re-prompts per order per hour, point to the dashboard (§17).",
  },
  {
    key: "vendor.phone_frozen",
    audience: "vendor",
    step: 17,
    why: "A vendor 'this wasn't me' freezes that staff phone and alerts the owner (§18).",
  },
  {
    key: "vendor.staff_alert",
    audience: "vendor",
    step: 17,
    why: "Owner alert when a lock or step-up fires on another staff member's number (§14, §17 'Who gets which message').",
  },
  {
    key: "vendor.payout_failed",
    audience: "vendor",
    step: 17,
    why: "notification-service consumes payout.failed; no key tells the owner.",
  },
  {
    key: "vendor.payout_account_changed",
    audience: "vendor",
    step: 17,
    why: "§18 lists 'payout account changed' as a security change with 'This wasn't me'.",
  },
  {
    key: "vendor.approved",
    audience: "vendor",
    step: 17,
    why: "notification-service consumes vendor.approved (onboarding done).",
  },
];
