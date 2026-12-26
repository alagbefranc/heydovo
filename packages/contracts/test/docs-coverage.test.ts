import { describe, expect, it } from "vitest";

import { AGENT_TOOLS, ALL_EVENTS, ALL_METHODS, RPC, TEMPLATE_TODO, TEMPLATES } from "../src";

/**
 * The lists below are copied from docs/CONTRACTS.md and docs/CONVERSATION.md. The registry must
 * hold exactly these: nothing the docs name is missing, and nothing was added on the side.
 * Adding a contract means changing the doc and this list in the same commit.
 */
const EVENTS = `
message.received message.send message.delivered message.failed messaging.opted_out messaging.opted_in
security.secret_exposed handoff.requested handoff.ended
user.registered user.updated user.verified user.whatsapp_linked user.closed consent.changed
auth.phone_verified pin.set pin.reset pin.verified pin.failed pin.locked auth.reverify_required
vendor.applied vendor.approved vendor.paused vendor.resumed vendor.updated vendor.document_expiring vendor.document_expired
stock.changed quote.requested quote.sent quote.accepted quote.expired
order.draft_created order.awaiting_payment order.confirmed order.accepted order.declined
order.substitution_proposed order.item_refunded order.ready order.collected order.delivered order.completed order.cancelled
booking.confirmed booking.on_the_way booking.started booking.final_quote_sent booking.final_quote_answered booking.completed booking.cancelled booking.no_show
payment.succeeded payment.failed wallet.topped_up hold.created hold.captured hold.released refund.issued
payout.sent payout.failed chargeback.opened
delivery.quoted delivery.created delivery.assigned delivery.picked_up delivery.delivered delivery.cancelled delivery.failed
review.created review.hidden dispute.opened dispute.updated dispute.resolved settings.changed flag.changed
security.block_set security.factor_added security.factor_changed security.block_lifted privacy.erasure_completed wallet.closed chargeback.closed
client.linked client.unlinked delivery.over_cap delivery.absorbed_over_cap delivery.over_cap_cancelled delivery.no_courier
payout_account.changed refund.review_required vendor.status_changed
`;

const METHODS: Record<string, string> = {
  "user-service":
    "getByPhone getByBsuid getById getErasureTarget getCourierContact getDeliveryAddress createPending updateProfile addAddress listAddresses setDefaultAddress recordConsent getOnboarding setOnboardingStep exportData closeAccount saveEmailAddress confirmEmailAddress removeEmailAddress getSecurityEmail",
  "auth-security-service":
    "createSecureLink consumeSecureLinks resolveLink startOtp verifyOtp setPin verifyPin verifyVaultPin startPinReset getSpendAllowance redeemApproval redeemVaultPass getVaultChangeState issueActionCode verifyActionCode verifyStaffSession verifyVendorSession verifyApplicantSession requireReverification checkSecretExposure getCommandPolicy recordCommandSignal approveStaffAction redeemStaffApprovals listBlocks liftBlock freeze unfreeze verifyStepUp createVendorActionLink useVendorActionLink listStepUpCodes startPasskeyCheck finishPasskeyCheck startPasskeyRegistration finishPasskeyRegistration startEmailCode finishEmailCode addEmail confirmEmail startFactorAdd removeFactor cancelFactor startClientLink redeemClientLink getClientAccess endClientLink",
  "vendor-service":
    "apply getVendor updateProfile getUploadUrl reviewDocument setStatus listCandidates getAvailability holdSlot releaseSlot getStaffByPhone getPayoutAccount startStaffPhoneVerification confirmStaffPhone getAlertRecipients pauseLocation resumeLocation getApplication getApplicationUploadUrl getPickupLocation getPayoutContact getVendorTimezone getSetup saveSetup uploadDocument uploadApplicationDocument getDocumentFile",
  "catalogue-quotes-service":
    "searchProducts searchServices getProducts getService upsertProduct bulkUpload upsertService createQuoteRequest submitQuote acceptQuote getRankingWeights listVendorProducts listVendorServices getVendorProduct getVendorService setProductStock uploadProductImage getProductImages startImport addImportRows addImportPage getImport listImports saveImportItem publishImport discardImport",
  "order-booking-service":
    "createDraft updateDraft requestConfirmation markSummaryShown createBookingDraft requestBookingConfirmation getStatus cancel switchFulfilment accept decline proposeSubstitution markReady verifyPickupCode updateBookingStatus submitFinalQuote chooseOverCapOption requestExtraConfirmation listVendorOrders listVendorBookings getTrackLink getFinalQuoteLink getFinalQuote answerFinalQuote",
  "wallet-payments-service":
    "getBalance createTopUpLink hold capture release createPaymentLink refund getLedger runPayouts createConnectOnboardingLink getPayoutSetup closeWallet getVendorStatement getCheckoutUrl getPaymentSession getChargebackCase submitChargebackEvidence compensateVendor listVendorPayouts getVendorEarnings createVaultLink getVault startCardSetup setDefaultCard removeCard listCards getDefaultCard",
  "messaging-gateway": "lookupNumber relayModel sendOneTimeCode readMenuPage",
  "notification-service":
    "sendSecurityCode sendEmailConfirm sendClientLink savePushSubscription deletePushSubscription getPreferences setPreference",
  "delivery-service": "quote book cancel get",
  "reviews-disputes-service":
    "createReview replyToReview hideReview openDispute addDisputeMessage resolveDispute listVendorReviews",
  "admin-service": "listReviewItems assignReviewItem resolveReviewItem",
  "analytics-service":
    "getOrderReport getCustomerReport getOnboardingReport getConfirmationReport getVendorAnswerReport getRefundReport getOverCapReport",
  "mcp-connector-service": "listClients unlinkClient",
};

const TOOLS =
  "get_profile save_onboarding_field send_setup_link search_products search_services get_delivery_quote create_order_draft update_order_draft create_booking_draft request_quote confirm_order confirm_booking get_balance create_topup_link show_vault track cancel switch_fulfilment open_dispute leave_review update_address set_language handoff_to_human";

const TEMPLATE_KEYS = `
summary.product summary.booking confirm.pin_link confirm.pay_link order.confirmed order.accepted order.ready_pickup
delivery.picked_up delivery.arriving order.delivered booking.confirmed booking.on_the_way booking.started booking.final_quote booking.done order.cancelled refund.issued payment.failed
wallet.low_balance pin.locked pin.reset_hold cancel.confirm
secret.exposed_warning secret.otp_in_chat secret.reminder secret.number_hidden
emergency.safety_first handoff.started handoff.ended error.generic
security.was_this_you security.frozen security.unfrozen security.not_me_link muse.linked muse.unlinked muse.link_sent delivery.short_delay delivery.no_courier
marketing.footer_stop messaging.start_confirmed messaging.help
onboarding.welcome onboarding.ask_name onboarding.not_served onboarding.setup_link onboarding.vault_offer vault.link
vendor.new_order vendor.new_booking vendor.order_reminder vendor.accepted_ready_prompt vendor.already_done
vendor.late_reply vendor.order_cancelled vendor.pause_confirm vendor.paused vendor.resumed vendor.stepup_code_required
vendor.help vendor.which_do_you_mean vendor.payout_sent vendor.document_expiring
`;

const words = (list: string): string[] => list.split(/\s+/).filter((word) => word !== "");
const sorted = (list: readonly string[]): string[] => [...list].sort();

describe("the registry holds exactly what the docs list", () => {
  it("94 events", () => {
    expect(words(EVENTS)).toHaveLength(94);
    expect(sorted(ALL_EVENTS.map((def) => def.type))).toEqual(sorted(words(EVENTS)));
  });

  it("205 RPC methods across 13 services", () => {
    expect(Object.values(METHODS).flatMap(words)).toHaveLength(205);
    expect(ALL_METHODS).toHaveLength(205);
    expect(sorted(Object.keys(RPC))).toEqual(sorted(Object.keys(METHODS)));
    for (const [service, names] of Object.entries(METHODS)) {
      const registered = ALL_METHODS.filter((def) => def.service === service).map(
        (def) => def.name,
      );
      expect(sorted(registered), service).toEqual(sorted(words(names)));
    }
  });

  it("23 agent tools", () => {
    expect(sorted(Object.keys(AGENT_TOOLS))).toEqual(sorted(words(TOOLS)));
    expect(words(TOOLS)).toHaveLength(23);
  });

  it("63 message templates, 15 of them for vendors", () => {
    expect(words(TEMPLATE_KEYS)).toHaveLength(63);
    expect(sorted(Object.keys(TEMPLATES))).toEqual(sorted(words(TEMPLATE_KEYS)));
    expect(Object.keys(TEMPLATES).filter((key) => key.startsWith("vendor."))).toHaveLength(15);
  });

  it("only four secret.* templates exist (docs/CONTRACTS.md)", () => {
    expect(sorted(Object.keys(TEMPLATES).filter((key) => key.startsWith("secret.")))).toEqual([
      "secret.exposed_warning",
      "secret.number_hidden",
      "secret.otp_in_chat",
      "secret.reminder",
    ]);
  });

  it("the templates still to write are named, and none of them exists yet", () => {
    const keys = TEMPLATE_TODO.map((todo) => todo.key);
    for (const key of [
      "otp.code",
      "order.substitution_offer",
      "order.vendor_declined",
      "task.working_on_it",
    ]) {
      expect(keys, key).toContain(key);
    }
    for (const todo of TEMPLATE_TODO) {
      expect(TEMPLATES, todo.key).not.toHaveProperty(todo.key);
      expect(todo.step).toBeGreaterThanOrEqual(2);
      expect(todo.step).toBeLessThanOrEqual(23);
    }
  });

  it("every contract is still a draft: nothing is published before its service is built", () => {
    for (const def of ALL_METHODS) expect(def.status, def.id).toBe("draft");
    for (const def of ALL_EVENTS) expect(def.status, def.type).toBe("draft");
  });
});
