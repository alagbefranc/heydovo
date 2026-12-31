import type { Locale } from "@heydovo/contracts";

/**
 * Every word the secure pages show, in English and French (test/i18n.test.ts keeps the keys and
 * placeholders equal). French puts U+00A0 before ? ! : ; (packages/ui fonts have no U+202F). The
 * French copy is not yet reviewed by a native speaker (as the contracts' FRENCH_COPY).
 */

const en = {
  // Shell
  languageLabel: "Language",
  switchTo: "Français",
  switchToLang: "fr",
  homeLabel: "Hey Dovo",
  loading: "Checking your link…",
  working: "One moment…",
  backToChat: "You can close this page and go back to your chat with Dovo.",
  legalTerms: "Terms",
  legalPrivacy: "Privacy",
  legalRefunds: "Refunds",
  stepOf: "Step {n} of {total}",
  continue: "Continue",
  tryAgain: "Try again",

  // Full-page states
  expiredTitle: "This link has expired",
  expiredBody:
    "Links work for a short time to keep your account safe. Ask Dovo in chat for a new one.",
  usedTitle: "This link was already used",
  usedBody: "Each link works once. If that wasn't you, tell Dovo in chat right away.",
  invalidTitle: "This link doesn't work",
  invalidBody: "Check that you opened the whole link from your message, or ask Dovo for a new one.",
  // Stripe Checkout's return pages (/l/paid, /l/pay-cancelled): no link, so nothing about an order.
  paidTitle: "Thanks for paying",
  paidBody: "Dovo will text you to confirm. You can close this page.",
  payCancelledTitle: "No payment was taken",
  payCancelledBody:
    "You can close this page. To pay or make a change, reply to Dovo's text and ask for a new link.",
  // /l/pay: the pay page reloaded after its token left the address (D-152 owner amendment).
  payReloadTitle: "Check with Dovo",
  payReloadBody:
    "If you already paid, Dovo will text you to confirm. If not, ask Dovo for a new link.",
  frozenTitle: "Your account is frozen",
  frozenBody:
    "Nothing can be paid or changed until support checks it with you. Reply in chat or write to support@heydovo.com.",
  lockedTitle: "Your PIN is locked",
  lockedBody:
    "Too many wrong tries. Reset your PIN to use your saved card again. Payment links still work.",
  lockedAction: "Text me a reset link",
  resetSentTitle: "Check your messages",
  resetSentBody: "We texted you a link to reset your PIN. It works until {time}.",
  resetRequiredTitle: "Your PIN needs a reset",
  resetRequiredBody:
    "For your safety, set a new PIN before you approve with your saved card. Payment links still work.",
  resetHoldTitle: "Your new PIN isn't active yet",
  resetHoldBody:
    "Card approvals with a PIN are limited for 24 hours after a reset. You can still pay with a payment link.",
  blockedTitle: "We can't do this right now",
  blockedBody:
    "A security check is in progress on your account. Support will reach out, or write to support@heydovo.com.",
  slowDownTitle: "Please wait a little",
  slowDownBody: "There have been too many tries. Wait a few minutes, then try again.",
  retryTitle: "Something went wrong",
  retryBody: "Nothing was charged or changed. Check your connection and try again.",
  // "Are you a person?" (D-262): right above Cloudflare's box, then what a check that failed says.
  checkAsk: "One quick check: tick the box to go on.",
  uncheckedTitle: "We couldn't confirm you're a person",
  uncheckedBody:
    "Nothing was charged or changed. Check your connection and try again. Tick the box if you see one.",
  checkSilentBody:
    "Nothing was charged or changed. A content or ad blocker, or a weak connection, can cause this.",
  retiredTitle: "This link is no longer used",
  retiredBody:
    "Hey Dovo doesn't keep a balance any more. Your saved card in the Vault is charged only when an order is fulfilled.",

  // OTP
  otpTitle: "Confirm it's you",
  otpBody: "We'll text a 6-digit code to the number this link was sent to.",
  otpSend: "Text me a code",
  otpLabel: "6-digit code",
  otpHint: "Sent by text just now.",
  otpVerify: "Confirm code",
  otpResend: "Send a new code",
  otpIncorrect: "That code isn't right. Check it and try again.",
  otpExpired: "That code has expired. Send a new one.",

  // PIN
  pinLabel: "PIN",
  pinHint: "4 to 6 digits.",
  pinNewTitle: "Choose your PIN",
  pinNewBody:
    "You'll use it to approve payments with your saved card. Never share it, not even with Dovo.",
  pinExistingTitle: "Enter your Hey Dovo PIN",
  pinExistingBody: "You already chose a PIN. Enter it to finish setting up.",
  pinConfirmLabel: "Enter the same PIN again",
  pinSave: "Save PIN",
  pinMismatch: "The two PINs don't match.",
  pinWeak: "That PIN is too easy to guess. Avoid repeats and sequences like 1234.",
  pinReused: "Choose a PIN you haven't used before.",
  pinIncorrect: "That PIN isn't right. Try again.",
  pinResend: "That didn't go through. Enter your PIN again.",
  pinUnchecked: "We couldn't confirm you're a person. Enter your PIN again.",
  pinCheckSilent:
    "We couldn't confirm you're a person. A content or ad blocker, or a weak connection, can cause this. Enter your PIN again.",
  pinFormat: "Enter 4 to 6 digits.",

  // Setup
  setupTitle: "Set up Hey Dovo",
  setupGreeting: "Hi {name}, let's set up your account.",
  consentTitle: "A few agreements",
  consentTerms: "I agree to the Terms of Service",
  consentPrivacy: "I agree to the Privacy Policy",
  consentMarketing: "Send me occasional offers by text (optional)",
  consentRequired: "Agree to the Terms and the Privacy Policy to continue.",
  passkeyTitle: "Add Face ID or fingerprint",
  passkeyBody:
    "If you ever forget your PIN, this lets you reset it safely without waiting for support.",
  passkeyAdd: "Add passkey",
  passkeySkip: "Not now",
  passkeyFailed: "That didn't work. You can try again or skip for now.",
  emailTitle: "Add an email for PIN resets",
  emailBody: "Optional. We'll send a link to confirm it. It's only used to reset your PIN.",
  emailLabel: "Email",
  emailAdd: "Send confirmation",
  emailSkip: "Skip",
  emailSent: "Check your inbox and tap the link to confirm.",
  emailInvalid: "Check the email address and try again.",
  emailNotAdded: "This email couldn't be added right now. You can add it later from your chat.",
  setupDoneTitle: "You're all set",
  setupDoneBody: "Your PIN is saved. Go back to your chat and tell Dovo what you need.",

  // Order summary
  summaryTitle: "Your order",
  summaryFrom: "From {store}",
  summaryRef: "Order {ref}",
  summarySubtotal: "Items",
  summaryTax: "Taxes",
  summaryDelivery: "Delivery",
  summaryService: "Service fee",
  summaryTotal: "Total",
  summaryPickup: "Pickup",
  summaryQty: "{qty} ×",

  // Approve
  approveTitle: "Approve your order",
  approveBody:
    "Check your order, then approve it. Your saved card is held now and charged only when the order is fulfilled.",
  approveButton: "Approve {amount}",
  approvePinTitle: "Enter your PIN",
  approveNoCardTitle: "No saved card for this order",
  approveNoCardBody:
    "Nothing was charged. Go back to your chat and ask Dovo for a payment link instead.",
  approvePinButton: "Confirm {amount}",
  notApprovableTitle: "This order can't be approved here",
  notApprovableBody:
    "Its total or status changed after this link was sent, so nothing was charged. Go back to your chat and ask Dovo for a new summary.",
  approveDoneTitle: "Approved",
  approveDoneBody: "Dovo is sending your order to the store. You'll get updates in chat.",
  forgotPin: "Forgot your PIN?",
  // The card the PIN approves (D-156 item 8): chosen for this order only.
  approvePayingWith: "Paying with",
  approveChange: "Change",
  approveChangeLabel: "Change the card for this order",
  approveChooseTitle: "Choose a card",
  approveChooseBody: "For this order only. Your default card stays the same.",
  approveChooseLabel: "Saved cards",
  approveChooseButton: "Use this card",
  approvePinBodyCard: "Your PIN approves {amount} on {card} for this order.",
  back: "Back",

  // Reset
  resetTitle: "Reset your PIN",
  resetFactorBody: "To keep your account safe, confirm it's you with something only you have.",
  resetUsePasskey: "Use Face ID or fingerprint",
  resetUseEmail: "Email me a code",
  resetNeither: "I have neither",
  emailCodeTitle: "Check your email",
  emailCodeBody: "We sent a 6-digit code to the email you confirmed. It works for 10 minutes.",
  emailCodeLabel: "Code from your email",
  supportTitle: "Support will check it's you",
  supportBody:
    "Without a passkey or a confirmed email, a person on our team confirms your identity first. Your current PIN stays until then. Reply in chat to start.",
  resetDoneTitle: "Your new PIN is saved",
  resetDoneNotice: "Card approvals limited for 24 hours",
  resetDoneBody:
    "For your safety, card approvals with your PIN are limited for the next 24 hours. You can still pay with a payment link.",

  // Pay link
  payTitle: "Review and pay",
  payBody: "Check your order, then pay securely with Stripe.",
  payButton: "Pay {amount}",
  payRedirecting: "Opening secure checkout…",
  // Pay link, Stripe's card form on this page (D-152)
  payCardHeading: "Payment",
  payCardNote: "Your card details go straight to Stripe. Hey Dovo never sees them.",
  payCardLoading: "Loading the secure card form…",
  payFailed: "The payment didn't go through. Check your details and try again.",
  payConfirmingTitle: "Confirming your payment",
  payConfirmingBody: "This takes a few seconds. Please keep this page open.",
  payDoneTitle: "Payment approved",
  payDoneBody: "Dovo will text you to confirm.",
  payPendingTitle: "Almost done",
  payPendingBody:
    "Your card was approved. Dovo will text you once the payment is confirmed. You can close this page.",
  payUncheckedTitle: "We'll text you",
  payUncheckedBody:
    "We couldn't confirm this payment from here. Dovo will text you about it. You can close this page.",
  payEndedTitle: "This order was closed",
  payEndedBody:
    "It closed before the payment was confirmed, so any hold on your card for it is released, or the payment refunded. Reply to Dovo's text to start again.",

  // Track
  trackTitle: "Order {ref}",
  trackTitleBooking: "Booking {ref}",
  trackEta: "Expected around {time}",
  trackCourier: "Follow the courier",
  trackTimeline: "Progress",
  trackEmpty: "No updates yet.",
  trackStep_paid: "Paid",
  trackStep_preparing: "Being prepared",
  trackStep_onTheWay: "On the way",
  trackStep_delivered: "Delivered",
  trackStep_readyForPickup: "Ready for pickup",
  trackStep_pickedUp: "Picked up",
  trackStep_booked: "Booked",
  trackStep_working: "Work in progress",
  trackStep_done: "Done",
  trackAt_delivered: "Delivered at {time}",
  trackAt_pickedUp: "Picked up at {time}",
  trackAt_done: "Done at {time}",
  trackCancelTitle: "Need to cancel?",
  trackCancelHint:
    "Ask Dovo in chat before the work starts. If it's late, Dovo texts you a secure link to confirm with your PIN.",
  trackReportTitle: "Report a problem",
  trackReportHint:
    "If something's wrong with this booking, tell Dovo in chat or write to support@heydovo.com.",

  // A booking's details (the tracking page and the late cancel)
  bookingService: "Service",
  bookingPro: "Pro",
  bookingWhen: "When",
  bookingPrice: "Price before tax",
  bookingKicker: "Booking {ref}",

  // The final price (D-166 items 2 to 5, 18, 21; D-184)
  finalTitle: "Approve the final price",
  finalBody: "{pro} sent the final price for your booking. Check it, then approve or decline.",
  finalWork: "What was done",
  finalJob: "Price before tax",
  finalTotal: "Final price",
  finalApproved: "Already approved",
  finalExtra: "Difference to pay",
  finalSame: "This is the price you already approved.",
  finalDeadline:
    "If you don't answer in time, only the {approved} you already approved is charged.",
  finalApprove: "Approve {amount}",
  finalDecline: "Decline",
  finalDeclineConfirmTitle: "Are you sure?",
  finalDeclineConfirmRevisable: "The pro can send you one revised price.",
  finalDeclineConfirmFinal:
    "This ends the job. Only the {approved} you already approved is charged.",
  finalDeclineConfirmYes: "Yes, decline",
  finalDeclineConfirmBack: "Go back",
  finalApprovedTitle: "Final price approved",
  finalApprovedBody: "Dovo charges {total} and texts you once it's done.",
  finalPayTitle: "Pay the difference",
  finalPayBody: "Dovo will text you a link to pay the {extra} difference.",
  finalDeclinedTitle: "Price declined",
  finalDeclinedBody:
    "We told {pro}. They can send one revised price, and Dovo will text you if they do.",
  finalDeclinedFinalBody:
    "We told {pro}. Only the {approved} you already approved is charged. Our team follows up with the pro.",
  finalReplacedTitle: "This price was replaced",
  finalReplacedBody: "The pro sent a new price. Open the newest link Dovo texted you.",
  finalAnsweredApprovedTitle: "You approved this price",
  finalAnsweredApprovedBody: "There's nothing more to do here. Dovo texts you about this booking.",
  finalAnsweredDeclinedTitle: "You declined this price",
  finalAnsweredDeclinedBody: "If the pro sends a revised price, Dovo will text you a new link.",
  finalClosedTitle: "This price can't be answered any more",
  finalClosedBody:
    "It was already answered, or the time to answer ended. Dovo will text you what happens next.",
  finalNotApprovableTitle: "This price can't be approved here",
  finalNotApprovableBody: "Nothing was charged. Ask Dovo in chat about your booking.",
  finalUsedBody:
    "This price was already answered, or the time to answer ended. Dovo will text you what happens next.",

  // The late cancel (D-166 items 6, 17; D-079)
  lateTitle: "Cancel your booking?",
  lateBody: "It's a late cancel, so the {amount} you paid isn't refunded.",
  lateCancel: "Cancel booking",
  lateKeep: "Keep my booking",
  latePinBody: "Your PIN confirms the cancel. The {amount} you paid isn't refunded.",
  latePinButton: "Confirm cancel",
  lateDoneTitle: "Cancelling your booking",
  lateDoneBody:
    "If the pro hasn't started the work, your booking is cancelled and Dovo texts you to confirm.",
  lateKeptTitle: "Your booking stays",
  lateKeptBody: "Nothing changed.",
  lateNotCancellableTitle: "This booking can't be cancelled here",
  lateNotCancellableBody:
    "The work may have started, and then it can't be cancelled. If something's wrong, tell Dovo in chat.",
  lateLockedBody:
    "Too many wrong tries, so your PIN can't confirm a cancel right now. Ask Dovo in chat for help.",
  lateResetRequiredBody:
    "Your PIN needs a reset before it can confirm a cancel. Ask Dovo in chat for help.",

  // Privacy
  privacyTitle: "Your privacy",
  privacyBody: "Choose what you'd like to do with your information.",
  privacyAccess: "Send me a copy of my data",
  privacyPortability: "Send my data in a portable file",
  privacyClose: "Close my account",
  privacyCorrect: "To correct your details, just tell Dovo in chat.",
  privacyCloseConfirmTitle: "Close your account?",
  privacyCloseConfirmBody:
    "Your account and saved card are removed. Orders already placed finish first. This can't be undone.",
  privacyCloseConfirm: "Yes, close my account",
  privacyCancel: "Keep my account",
  privacyRequested: "Request received. We'll text you when it's ready, within 30 days.",
  privacyClosed: "Your account is closed. Your data will be erased within 30 days.",
  privacyOpenOrders: "You have orders in progress. Close your account once they're done.",

  // Not me
  notMeTitle: "Wasn't you?",
  notMeBody:
    "Freeze your account now. Nothing can be paid or changed until support checks it with you. You can undo it later.",
  notMeButton: "Freeze my account",
  frozenDoneTitle: "Your account is frozen",
  frozenDoneBody:
    "No payments or changes can happen now. Support will contact you by text to check what happened.",
  staffFrozenDoneBody:
    "This phone can no longer act for the store. Your store's owner and our support team have been told.",

  // Unfreeze
  unfreezeTitle: "Unfreeze your account",
  unfreezeBody: "Confirm it's you, then enter your PIN.",
  unfreezeButton: "Unfreeze",
  unfreezeDoneTitle: "Your account is active again",
  unfreezeNotLiftable: "This freeze can only be lifted by support. Reply in chat and we'll help.",

  // Muse
  museTitle: "Link Meta Muse",
  museBody:
    "Muse will be able to see your orders and start new ones. Every payment still needs your approval on a page like this one.",
  museButton: "Link Muse",
  museDoneTitle: "Muse is linked",
  museDoneBody: "You can unlink it any time from the link Dovo sends when you ask.",

  // Clients
  clientsTitle: "Linked apps",
  clientsBody: "These apps can act for you. Unlinking stops them at once.",
  clientsEmpty: "No apps are linked.",
  clientsUnlink: "Unlink {name}",
  clientsScopeRead: "Can see your orders",
  clientsScopeOrder: "Can start orders",
  clientsLinked: "Linked {date}",

  // Vendor action
  vendorReadyTitle: "Mark order {ref} ready",
  vendorReadyBody: "{store}. A courier is booked when you confirm.",
  vendorReadyButton: "Mark {ref} ready",
  vendorPauseTitle: "Pause {store}",
  vendorPauseBody: "New orders stop until you resume the store.",
  vendorPauseButton: "Pause store",
  vendorUnavailable: "This action isn't available from a link yet. Use the vendor dashboard.",

  // Factor
  factorTitle: "Your security settings",
  factorBody: "Add or remove the passkey or email you use to reset your PIN.",
  factorAddPasskey: "Add a passkey",
  factorAddEmail: "Add an email",
  factorRemovePasskey: "Remove passkey",
  factorRemoveEmail: "Remove email",
  factorPinBody: "Enter your current PIN to confirm.",
  factorWait:
    "Your new setting counts for PIN resets after 72 hours. We texted you a link to cancel it if it wasn't you.",
  factorRemoved: "Removed. We texted you a link to undo it if it wasn't you.",
  factorRefused: "This can't be changed from here right now. Support will help: reply in chat.",

  // Factor cancel / undo, email confirm
  factorCancelTitle: "Cancel the new security setting?",
  factorCancelBody:
    "Someone added a passkey or email to your account. If it wasn't you, cancel it.",
  factorCancelButton: "Cancel it",
  factorCancelDone: "Cancelled. If you think someone else has your phone, freeze your account too.",
  factorUndoTitle: "Your security settings changed",
  factorUndoBody: "If it wasn't you, freeze your account now. Support will help you put it right.",
  emailConfirmTitle: "Confirm your email",
  emailConfirmBody: "Confirm this address so you can use it to reset your PIN.",
  emailConfirmButton: "Confirm email",
  emailConfirmDone: "Your email is confirmed.",
  doneTitle: "Done",

  // The Vault (D-089, D-156): saved cards kept by Stripe, and Dovo Points.
  vaultTitle: "Your Vault",
  vaultOpenBody: "Enter your PIN to see your saved cards and Dovo Points.",
  vaultOpenButton: "Open my Vault",
  vaultCardsHeading: "Saved cards",
  vaultCardsEmpty: "No saved cards yet.",
  vaultCard: "{brand} •••• {last4}",
  vaultCardSpoken: "{brand} ending in {last4}",
  vaultCardSpokenGeneric: "Card ending in {last4}",
  vaultCardGeneric: "Card",
  vaultExpires: "Expires {date}",
  vaultExpired: "Expired {date}",
  vaultDefault: "Default",
  vaultMakeDefault: "Make default",
  vaultRemove: "Remove",
  vaultMakeDefaultLabel: "Make default: {card}",
  vaultRemoveLabel: "Remove {card}",
  vaultAdd: "Add a card",
  vaultFull: "Your Vault holds 10 cards at most. Remove one to add another.",
  vaultPointsHeading: "Dovo Points",
  vaultPointsNone: "No points yet.",
  vaultPointsArriving: "{points} arriving on {date}",
  vaultPointsBelowZero: "Below zero after a refund. Your next orders fill it back.",
  vaultDefaultTitle: "Change your default card",
  vaultDefaultBody: "Enter your PIN to make {card} your default card.",
  vaultDefaultButton: "Make default",
  vaultRemoveTitle: "Remove this card?",
  vaultRemoveBody: "Enter your PIN to remove {card} from your Vault.",
  vaultRemoveButton: "Remove card",
  vaultKeep: "Keep it",
  vaultDefaultDone: "{card} is now your default card.",
  vaultRemoved: "{card} was removed.",
  vaultRemovedDefault:
    "{card} was removed. Another card is now your default. Open your Vault again to see which one.",
  vaultOpenHolds:
    "Cards can't be removed while an order is waiting to be charged. Try again once it's done.",
  vaultCardGone: "That card is no longer in your Vault.",
  vaultCardGoneDefault:
    "That card is no longer in your Vault. Open your Vault again to see which card is now your default.",
  vaultReadOnlyTitle: "View only",
  vaultReadOnlyFrozen:
    "Your account is frozen, so cards can't be added, removed or changed. Reply in chat or write to support@heydovo.com.",
  vaultReadOnlyHold:
    "For your safety, cards can't be added, removed or changed for 24 hours after a PIN reset.",
  vaultAddTitle: "Add a card",
  vaultAddBody: "Enter your PIN, then your card details.",
  vaultCardHeading: "New card",
  vaultCardNote:
    "Your card details go straight to Stripe, which keeps them. Hey Dovo never sees them.",
  vaultSaveCard: "Save card",
  vaultSaveFailed: "The card wasn't saved. Check your details and try again.",
  vaultAddingTitle: "Adding your card",
  vaultAddingBody: "It shows in your Vault within a minute. If it doesn't, ask Dovo in chat.",
  vaultLockedBody:
    "Too many wrong tries. Ask Dovo in chat to reset your PIN, then open your Vault again.",
  vaultResetRequiredBody:
    "For your safety, set a new PIN first. Ask Dovo in chat for a reset link, then open your Vault again.",
  // A Vault link while the Vault page is off (D-156 owner amendment 2026-12-07, item 4).
  vaultClosedTitle: "Your Vault isn't available right now",
  vaultClosedBody:
    "You can still pay for an order with a one-time payment link: just ask Dovo in chat.",
  // /l/vault: the Vault reloaded after its token left the address (adding a card, D-156).
  vaultReloadTitle: "Open your Vault again",
  vaultReloadBody:
    "If you just added a card, it shows in your Vault within a minute. To see it, open the link Dovo texted you again, or ask for a new one.",

  // Order statuses (timeline)
  status_DRAFT: "Draft",
  status_SUMMARY_SHOWN: "Summary shown",
  status_AWAITING_PAYMENT: "Waiting for payment",
  status_CONFIRMED: "Confirmed",
  status_ACCEPTED: "Accepted by the store",
  status_PREPARING: "Being prepared",
  status_READY: "Ready",
  status_COURIER_ASSIGNED: "Courier on the way to the store",
  status_PICKED_UP: "On its way to you",
  status_DELIVERED: "Delivered",
  status_READY_FOR_PICKUP: "Ready for pickup",
  status_COLLECTED: "Picked up",
  status_COMPLETED: "Completed",
  status_EXPIRED: "Expired",
  status_FAILED: "Didn't go through",
  status_DECLINED: "Declined by the store",
  status_AUTO_CANCELLED: "Cancelled automatically",
  status_CANCELLED: "Cancelled",
  status_DELIVERY_FAILED: "Delivery failed",
  status_UNCLAIMED: "Not picked up",
  status_BOOKED: "Booked",
  status_ON_THE_WAY: "On the way",
  status_STARTED: "Started",
  status_FINAL_QUOTE_PENDING: "Final price to approve",
  status_FINAL_APPROVED: "Final price approved",
  status_DONE: "Done",
  status_CANCELLED_LATE: "Cancelled late",
  status_VENDOR_CANCELLED: "Cancelled by the pro",
  status_NO_SHOW: "Missed appointment",
};

export type MessageKey = keyof typeof en;
export type Messages = Readonly<Record<MessageKey, string>>;

const fr: Messages = {
  languageLabel: "Langue",
  switchTo: "English",
  switchToLang: "en",
  homeLabel: "Hey Dovo",
  loading: "Vérification de votre lien…",
  working: "Un instant…",
  backToChat: "Vous pouvez fermer cette page et revenir à votre conversation avec Dovo.",
  legalTerms: "Conditions",
  legalPrivacy: "Confidentialité",
  legalRefunds: "Remboursements",
  stepOf: "Étape {n} sur {total}",
  continue: "Continuer",
  tryAgain: "Réessayer",

  expiredTitle: "Ce lien a expiré",
  expiredBody:
    "Les liens fonctionnent peu de temps pour protéger votre compte. Demandez-en un nouveau à Dovo.",
  usedTitle: "Ce lien a déjà été utilisé",
  usedBody:
    "Chaque lien ne fonctionne qu’une fois. Si ce n’était pas vous, dites-le à Dovo tout de suite.",
  invalidTitle: "Ce lien ne fonctionne pas",
  invalidBody:
    "Vérifiez que vous avez ouvert le lien complet de votre message, ou demandez-en un nouveau à Dovo.",
  paidTitle: "Merci pour votre paiement",
  paidBody: "Dovo vous écrira par texto pour confirmer. Vous pouvez fermer cette page.",
  payCancelledTitle: "Aucun paiement n’a été effectué",
  payCancelledBody:
    "Vous pouvez fermer cette page. Pour payer ou faire un changement, répondez au texto de Dovo et demandez un nouveau lien.",
  payReloadTitle: "Vérifiez auprès de Dovo",
  payReloadBody:
    "Si vous avez déjà payé, Dovo vous écrira pour confirmer. Sinon, demandez un nouveau lien à Dovo.",
  frozenTitle: "Votre compte est gelé",
  frozenBody:
    "Aucun paiement ni changement n’est possible avant que le soutien vérifie avec vous. Répondez dans la conversation ou écrivez à support@heydovo.com.",
  lockedTitle: "Votre NIP est verrouillé",
  lockedBody:
    "Trop d’essais incorrects. Réinitialisez votre NIP pour utiliser de nouveau votre carte enregistrée. Les liens de paiement fonctionnent toujours.",
  lockedAction: "M’envoyer un lien de réinitialisation",
  resetSentTitle: "Consultez vos messages",
  resetSentBody:
    "Nous vous avons texté un lien pour réinitialiser votre NIP. Il fonctionne jusqu’à {time}.",
  resetRequiredTitle: "Votre NIP doit être réinitialisé",
  resetRequiredBody:
    "Pour votre sécurité, choisissez un nouveau NIP avant d’approuver avec votre carte enregistrée. Les liens de paiement fonctionnent toujours.",
  resetHoldTitle: "Votre nouveau NIP n’est pas encore actif",
  resetHoldBody:
    "Les approbations par carte avec un NIP sont limitées pendant 24 heures après une réinitialisation. Vous pouvez quand même payer avec un lien de paiement.",
  blockedTitle: "Impossible pour le moment",
  blockedBody:
    "Une vérification de sécurité est en cours sur votre compte. Le soutien vous contactera, ou écrivez à support@heydovo.com.",
  slowDownTitle: "Patientez un peu",
  slowDownBody: "Il y a eu trop d’essais. Attendez quelques minutes, puis réessayez.",
  retryTitle: "Un problème est survenu",
  retryBody: "Rien n’a été facturé ni modifié. Vérifiez votre connexion et réessayez.",
  checkAsk: "Petite vérification\u00a0: cochez la case pour continuer.",
  uncheckedTitle: "Nous n’avons pas pu confirmer que vous êtes une personne",
  uncheckedBody:
    "Rien n’a été facturé ni modifié. Vérifiez votre connexion et réessayez. Cochez la case si vous en voyez une.",
  checkSilentBody:
    "Rien n’a été facturé ni modifié. Un bloqueur de contenu ou de publicités, ou une connexion faible, peut en être la cause.",
  retiredTitle: "Ce lien n’est plus utilisé",
  retiredBody:
    "Hey Dovo ne garde plus de solde. Votre carte enregistrée dans le coffre n’est débitée qu’une fois la commande livrée.",

  otpTitle: "Confirmez que c’est vous",
  otpBody: "Nous allons texter un code à 6 chiffres au numéro qui a reçu ce lien.",
  otpSend: "M’envoyer un code",
  otpLabel: "Code à 6 chiffres",
  otpHint: "Envoyé par texto à l’instant.",
  otpVerify: "Confirmer le code",
  otpResend: "Envoyer un nouveau code",
  otpIncorrect: "Ce code n’est pas le bon. Vérifiez-le et réessayez.",
  otpExpired: "Ce code a expiré. Demandez-en un nouveau.",

  pinLabel: "NIP",
  pinHint: "De 4 à 6 chiffres.",
  pinNewTitle: "Choisissez votre NIP",
  pinNewBody:
    "Il sert à approuver les paiements avec votre carte enregistrée. Ne le partagez jamais, même pas avec Dovo.",
  pinExistingTitle: "Entrez votre NIP Hey Dovo",
  pinExistingBody: "Vous avez déjà choisi un NIP. Entrez-le pour terminer la configuration.",
  pinConfirmLabel: "Entrez le même NIP de nouveau",
  pinSave: "Enregistrer le NIP",
  pinMismatch: "Les deux NIP ne correspondent pas.",
  pinWeak: "Ce NIP est trop facile à deviner. Évitez les répétitions et les suites comme 1234.",
  pinReused: "Choisissez un NIP que vous n’avez jamais utilisé.",
  pinIncorrect: "Ce NIP n’est pas le bon. Réessayez.",
  pinResend: "Ça n’a pas fonctionné. Entrez votre NIP de nouveau.",
  pinUnchecked:
    "Nous n’avons pas pu confirmer que vous êtes une personne. Entrez votre NIP de nouveau.",
  pinCheckSilent:
    "Nous n’avons pas pu confirmer que vous êtes une personne. Un bloqueur de contenu ou de publicités, ou une connexion faible, peut en être la cause. Entrez votre NIP de nouveau.",
  pinFormat: "Entrez de 4 à 6 chiffres.",

  setupTitle: "Configurer Hey Dovo",
  setupGreeting: "Bonjour {name}, configurons votre compte.",
  consentTitle: "Quelques accords",
  consentTerms: "J’accepte les conditions d’utilisation",
  consentPrivacy: "J’accepte la politique de confidentialité",
  consentMarketing: "M’envoyer des offres par texto de temps en temps (facultatif)",
  consentRequired: "Acceptez les conditions et la politique de confidentialité pour continuer.",
  passkeyTitle: "Ajouter Face ID ou l’empreinte",
  passkeyBody:
    "Si vous oubliez votre NIP, vous pourrez le réinitialiser en toute sécurité sans attendre le soutien.",
  passkeyAdd: "Ajouter une clé d’accès",
  passkeySkip: "Pas maintenant",
  passkeyFailed: "Ça n’a pas fonctionné. Réessayez ou passez cette étape.",
  emailTitle: "Ajouter un courriel pour réinitialiser le NIP",
  emailBody:
    "Facultatif. Nous enverrons un lien pour le confirmer. Il ne sert qu’à réinitialiser votre NIP.",
  emailLabel: "Courriel",
  emailAdd: "Envoyer la confirmation",
  emailSkip: "Passer",
  emailSent: "Consultez votre boîte de réception et touchez le lien pour confirmer.",
  emailInvalid: "Vérifiez l’adresse courriel et réessayez.",
  emailNotAdded:
    "Ce courriel n’a pas pu être ajouté pour l’instant. Vous pourrez l’ajouter plus tard dans la conversation.",
  setupDoneTitle: "Tout est prêt",
  setupDoneBody:
    "Votre NIP est enregistré. Revenez à la conversation et dites à Dovo ce qu’il vous faut.",

  summaryTitle: "Votre commande",
  summaryFrom: "De {store}",
  summaryRef: "Commande {ref}",
  summarySubtotal: "Articles",
  summaryTax: "Taxes",
  summaryDelivery: "Livraison",
  summaryService: "Frais de service",
  summaryTotal: "Total",
  summaryPickup: "Ramassage",
  summaryQty: "{qty} ×",

  approveTitle: "Approuvez votre commande",
  approveBody:
    "Vérifiez votre commande, puis approuvez-la. Votre carte enregistrée est bloquée maintenant et débitée seulement à la livraison de la commande.",
  approveButton: "Approuver {amount}",
  approvePinTitle: "Entrez votre NIP",
  approveNoCardTitle: "Aucune carte enregistrée pour cette commande",
  approveNoCardBody:
    "Rien n’a été facturé. Retournez à la conversation et demandez plutôt un lien de paiement à Dovo.",
  approvePinButton: "Confirmer {amount}",
  notApprovableTitle: "Cette commande ne peut pas être approuvée ici",
  notApprovableBody:
    "Son total ou son statut a changé après l’envoi de ce lien, donc rien n’a été facturé. Retournez à la conversation et demandez un nouveau récapitulatif à Dovo.",
  approveDoneTitle: "Approuvée",
  approveDoneBody:
    "Dovo envoie votre commande au commerce. Vous recevrez les mises à jour dans la conversation.",
  forgotPin: "NIP oublié ?",
  approvePayingWith: "Paiement avec",
  approveChange: "Changer",
  approveChangeLabel: "Changer la carte pour cette commande",
  approveChooseTitle: "Choisissez une carte",
  approveChooseBody: "Pour cette commande seulement. Votre carte par défaut ne change pas.",
  approveChooseLabel: "Cartes enregistrées",
  approveChooseButton: "Utiliser cette carte",
  approvePinBodyCard: "Votre NIP approuve {amount} sur {card} pour cette commande.",
  back: "Retour",

  resetTitle: "Réinitialiser votre NIP",
  resetFactorBody:
    "Pour protéger votre compte, confirmez que c’est vous avec ce que vous seul possédez.",
  resetUsePasskey: "Utiliser Face ID ou l’empreinte",
  resetUseEmail: "M’envoyer un code par courriel",
  resetNeither: "Je n’ai ni l’un ni l’autre",
  emailCodeTitle: "Consultez vos courriels",
  emailCodeBody:
    "Nous avons envoyé un code à 6 chiffres au courriel confirmé. Il fonctionne 10 minutes.",
  emailCodeLabel: "Code reçu par courriel",
  supportTitle: "Le soutien vérifiera que c’est vous",
  supportBody:
    "Sans clé d’accès ni courriel confirmé, une personne de notre équipe confirme d’abord votre identité. Votre NIP actuel reste en place d’ici là. Répondez dans la conversation pour commencer.",
  resetDoneTitle: "Votre nouveau NIP est enregistré",
  resetDoneNotice: "Approbations par carte limitées pendant 24\u00a0heures",
  resetDoneBody:
    "Pour votre sécurité, les approbations par carte avec votre NIP sont limitées pendant 24 heures. Vous pouvez quand même payer avec un lien de paiement.",

  payTitle: "Vérifier et payer",
  payBody: "Vérifiez votre commande, puis payez en toute sécurité avec Stripe.",
  payButton: "Payer {amount}",
  payRedirecting: "Ouverture du paiement sécurisé…",
  payCardHeading: "Paiement",
  payCardNote: "Les données de votre carte vont directement à Stripe. Hey Dovo ne les voit jamais.",
  payCardLoading: "Chargement du formulaire de carte sécurisé…",
  payFailed: "Le paiement n’a pas abouti. Vérifiez vos informations et réessayez.",
  payConfirmingTitle: "Confirmation de votre paiement",
  payConfirmingBody: "Cela prend quelques secondes. Gardez cette page ouverte.",
  payDoneTitle: "Paiement approuvé",
  payDoneBody: "Dovo vous écrira par texto pour confirmer.",
  payPendingTitle: "C’est presque fini",
  payPendingBody:
    "Votre carte a été acceptée. Dovo vous enverra un texto dès que le paiement sera confirmé. Vous pouvez fermer cette page.",
  payUncheckedTitle: "Nous vous écrirons",
  payUncheckedBody:
    "Nous n’avons pas pu confirmer ce paiement ici. Dovo vous enverra un texto à ce sujet. Vous pouvez fermer cette page.",
  payEndedTitle: "Cette commande a été fermée",
  payEndedBody:
    "Elle a été fermée avant la confirmation du paiement, donc toute retenue sur votre carte pour celle-ci est libérée, ou le paiement remboursé. Répondez au texto de Dovo pour recommencer.",

  trackTitle: "Commande {ref}",
  trackTitleBooking: "Réservation {ref}",
  trackEta: "Prévue vers {time}",
  trackCourier: "Suivre le livreur",
  trackTimeline: "Progression",
  trackEmpty: "Aucune mise à jour pour l’instant.",
  trackStep_paid: "Payée",
  trackStep_preparing: "En préparation",
  trackStep_onTheWay: "En route",
  trackStep_delivered: "Livrée",
  trackStep_readyForPickup: "Prête pour le ramassage",
  trackStep_pickedUp: "Ramassée",
  trackStep_booked: "Réservé",
  trackStep_working: "Travaux en cours",
  trackStep_done: "Terminé",
  trackAt_delivered: "Livrée à {time}",
  trackAt_pickedUp: "Ramassée à {time}",
  trackAt_done: "Terminé à {time}",
  trackCancelTitle: "Besoin d’annuler ?",
  trackCancelHint:
    "Écrivez à Dovo dans la conversation avant le début des travaux. Si c’est tardif, Dovo vous texte un lien sécurisé à confirmer avec votre NIP.",
  trackReportTitle: "Signaler un problème",
  trackReportHint:
    "Si quelque chose ne va pas avec cette réservation, dites-le à Dovo dans la conversation ou écrivez à support@heydovo.com.",

  bookingService: "Service",
  bookingPro: "Pro",
  bookingWhen: "Quand",
  bookingPrice: "Prix avant taxes",
  bookingKicker: "Réservation {ref}",

  finalTitle: "Approuvez le prix final",
  finalBody:
    "{pro} a envoyé le prix final de votre réservation. Vérifiez-le, puis acceptez-le ou refusez-le.",
  finalWork: "Ce qui a été fait",
  finalJob: "Prix avant taxes",
  finalTotal: "Prix final",
  finalApproved: "Déjà approuvé",
  finalExtra: "Différence à payer",
  finalSame: "C’est le prix que vous avez déjà approuvé.",
  finalDeadline: "Sans réponse à temps, seuls les {approved} déjà approuvés sont facturés.",
  finalApprove: "Approuver {amount}",
  finalDecline: "Refuser",
  finalDeclineConfirmTitle: "Voulez-vous vraiment refuser ?",
  finalDeclineConfirmRevisable: "Le pro peut vous envoyer un prix révisé, une seule fois.",
  finalDeclineConfirmFinal:
    "Le travail s’arrête là. Seuls les {approved} déjà approuvés sont facturés.",
  finalDeclineConfirmYes: "Oui, refuser",
  finalDeclineConfirmBack: "Revenir",
  finalApprovedTitle: "Prix final approuvé",
  finalApprovedBody: "Dovo facture {total} et vous écrit une fois que c’est fait.",
  finalPayTitle: "Payez la différence",
  finalPayBody: "Dovo vous textera un lien pour payer la différence de {extra}.",
  finalDeclinedTitle: "Prix refusé",
  finalDeclinedBody:
    "Nous l’avons dit à {pro}. Le pro peut envoyer un prix révisé une fois, et Dovo vous écrira si c’est le cas.",
  finalDeclinedFinalBody:
    "Nous l’avons dit à {pro}. Seuls les {approved} déjà approuvés sont facturés. Notre équipe fait le suivi avec le pro.",
  finalReplacedTitle: "Ce prix a été remplacé",
  finalReplacedBody:
    "Le pro a envoyé un nouveau prix. Ouvrez le lien le plus récent que Dovo vous a texté.",
  finalAnsweredApprovedTitle: "Vous avez approuvé ce prix",
  finalAnsweredApprovedBody:
    "Il n’y a plus rien à faire ici. Dovo vous écrit au sujet de cette réservation.",
  finalAnsweredDeclinedTitle: "Vous avez refusé ce prix",
  finalAnsweredDeclinedBody: "Si le pro envoie un prix révisé, Dovo vous textera un nouveau lien.",
  finalClosedTitle: "On ne peut plus répondre à ce prix",
  finalClosedBody:
    "On y a déjà répondu, ou le délai pour répondre est passé. Dovo vous écrira la suite.",
  finalNotApprovableTitle: "Ce prix ne peut pas être approuvé ici",
  finalNotApprovableBody:
    "Rien n’a été facturé. Écrivez à Dovo dans la conversation au sujet de votre réservation.",
  finalUsedBody:
    "On a déjà répondu à ce prix, ou le délai pour répondre est passé. Dovo vous écrira la suite.",

  lateTitle: "Annuler votre réservation ?",
  lateBody: "C’est une annulation tardive : les {amount} payés ne sont pas remboursés.",
  lateCancel: "Annuler la réservation",
  lateKeep: "Garder ma réservation",
  latePinBody: "Votre NIP confirme l’annulation. Les {amount} payés ne sont pas remboursés.",
  latePinButton: "Confirmer l’annulation",
  lateDoneTitle: "Annulation en cours",
  lateDoneBody:
    "Si le pro n’a pas commencé les travaux, votre réservation est annulée et Dovo vous écrit pour le confirmer.",
  lateKeptTitle: "Votre réservation est maintenue",
  lateKeptBody: "Rien n’a changé.",
  lateNotCancellableTitle: "Cette réservation ne peut pas être annulée ici",
  lateNotCancellableBody:
    "Les travaux ont peut-être commencé, et elle ne peut alors plus être annulée. Si quelque chose ne va pas, dites-le à Dovo dans la conversation.",
  lateLockedBody:
    "Trop d’essais incorrects : votre NIP ne peut pas confirmer une annulation pour le moment. Demandez de l’aide à Dovo dans la conversation.",
  lateResetRequiredBody:
    "Votre NIP doit être réinitialisé avant de confirmer une annulation. Demandez de l’aide à Dovo dans la conversation.",

  privacyTitle: "Vos renseignements personnels",
  privacyBody: "Choisissez ce que vous voulez faire de vos renseignements.",
  privacyAccess: "M’envoyer une copie de mes données",
  privacyPortability: "M’envoyer mes données dans un fichier transférable",
  privacyClose: "Fermer mon compte",
  privacyCorrect: "Pour corriger vos renseignements, dites-le simplement à Dovo.",
  privacyCloseConfirmTitle: "Fermer votre compte ?",
  privacyCloseConfirmBody:
    "Votre compte et votre carte enregistrée seront supprimés. Les commandes déjà passées se terminent d’abord. C’est irréversible.",
  privacyCloseConfirm: "Oui, fermer mon compte",
  privacyCancel: "Garder mon compte",
  privacyRequested: "Demande reçue. Nous vous texterons quand ce sera prêt, d’ici 30 jours.",
  privacyClosed: "Votre compte est fermé. Vos données seront effacées d’ici 30 jours.",
  privacyOpenOrders:
    "Vous avez des commandes en cours. Fermez votre compte une fois qu’elles sont terminées.",

  notMeTitle: "Ce n’était pas vous ?",
  notMeBody:
    "Gelez votre compte maintenant. Aucun paiement ni changement n’est possible avant que le soutien vérifie avec vous. Vous pourrez l’annuler plus tard.",
  notMeButton: "Geler mon compte",
  frozenDoneTitle: "Votre compte est gelé",
  frozenDoneBody:
    "Aucun paiement ni changement ne peut avoir lieu. Le soutien vous contactera par texto pour vérifier ce qui s’est passé.",
  staffFrozenDoneBody:
    "Ce téléphone ne peut plus agir pour le commerce. Le propriétaire et notre équipe de soutien ont été avisés.",

  unfreezeTitle: "Dégeler votre compte",
  unfreezeBody: "Confirmez que c’est vous, puis entrez votre NIP.",
  unfreezeButton: "Dégeler",
  unfreezeDoneTitle: "Votre compte est de nouveau actif",
  unfreezeNotLiftable:
    "Seul le soutien peut lever ce gel. Répondez dans la conversation et nous vous aiderons.",

  museTitle: "Lier Meta Muse",
  museBody:
    "Muse pourra voir vos commandes et en commencer de nouvelles. Chaque paiement demandera toujours votre approbation sur une page comme celle-ci.",
  museButton: "Lier Muse",
  museDoneTitle: "Muse est lié",
  museDoneBody: "Vous pouvez le délier en tout temps avec le lien que Dovo envoie sur demande.",

  clientsTitle: "Applications liées",
  clientsBody: "Ces applications peuvent agir pour vous. Les délier les arrête aussitôt.",
  clientsEmpty: "Aucune application n’est liée.",
  clientsUnlink: "Délier {name}",
  clientsScopeRead: "Peut voir vos commandes",
  clientsScopeOrder: "Peut commencer des commandes",
  clientsLinked: "Liée le {date}",

  vendorReadyTitle: "Marquer la commande {ref} comme prête",
  vendorReadyBody: "{store}. Un livreur est réservé quand vous confirmez.",
  vendorReadyButton: "Marquer {ref} prête",
  vendorPauseTitle: "Mettre {store} en pause",
  vendorPauseBody: "Les nouvelles commandes s’arrêtent jusqu’à la reprise.",
  vendorPauseButton: "Mettre en pause",
  vendorUnavailable:
    "Cette action n’est pas encore offerte par lien. Utilisez le tableau de bord commerçant.",

  factorTitle: "Vos paramètres de sécurité",
  factorBody:
    "Ajoutez ou retirez la clé d’accès ou le courriel qui sert à réinitialiser votre NIP.",
  factorAddPasskey: "Ajouter une clé d’accès",
  factorAddEmail: "Ajouter un courriel",
  factorRemovePasskey: "Retirer la clé d’accès",
  factorRemoveEmail: "Retirer le courriel",
  factorPinBody: "Entrez votre NIP actuel pour confirmer.",
  factorWait:
    "Le nouveau paramètre comptera pour les réinitialisations après 72 heures. Nous vous avons texté un lien pour l’annuler si ce n’était pas vous.",
  factorRemoved: "Retiré. Nous vous avons texté un lien pour l’annuler si ce n’était pas vous.",
  factorRefused:
    "Impossible de le changer ici pour le moment. Le soutien vous aidera : répondez dans la conversation.",

  factorCancelTitle: "Annuler le nouveau paramètre de sécurité ?",
  factorCancelBody:
    "Quelqu’un a ajouté une clé d’accès ou un courriel à votre compte. Si ce n’était pas vous, annulez-le.",
  factorCancelButton: "L’annuler",
  factorCancelDone:
    "Annulé. Si vous croyez que quelqu’un a votre téléphone, gelez aussi votre compte.",
  factorUndoTitle: "Vos paramètres de sécurité ont changé",
  factorUndoBody:
    "Si ce n’était pas vous, gelez votre compte maintenant. Le soutien vous aidera à tout remettre en ordre.",
  emailConfirmTitle: "Confirmez votre courriel",
  emailConfirmBody:
    "Confirmez cette adresse pour pouvoir l’utiliser afin de réinitialiser votre NIP.",
  emailConfirmButton: "Confirmer le courriel",
  emailConfirmDone: "Votre courriel est confirmé.",
  doneTitle: "Terminé",

  vaultTitle: "Votre coffre",
  vaultOpenBody: "Entrez votre NIP pour voir vos cartes enregistrées et vos points Dovo.",
  vaultOpenButton: "Ouvrir mon coffre",
  vaultCardsHeading: "Cartes enregistrées",
  vaultCardsEmpty: "Aucune carte enregistrée pour l’instant.",
  vaultCard: "{brand} •••• {last4}",
  vaultCardSpoken: "la carte {brand} se terminant par {last4}",
  vaultCardSpokenGeneric: "la carte se terminant par {last4}",
  vaultCardGeneric: "Carte",
  vaultExpires: "Expire {date}",
  vaultExpired: "Expirée {date}",
  vaultDefault: "Par défaut",
  vaultMakeDefault: "Mettre par défaut",
  vaultRemove: "Retirer",
  vaultMakeDefaultLabel: "Mettre par défaut\u00a0: {card}",
  vaultRemoveLabel: "Retirer {card}",
  vaultAdd: "Ajouter une carte",
  vaultFull: "Votre coffre garde au plus 10 cartes. Retirez-en une pour en ajouter une autre.",
  vaultPointsHeading: "Points Dovo",
  vaultPointsNone: "Aucun point pour l’instant.",
  vaultPointsArriving: "{points} à venir le {date}",
  vaultPointsBelowZero: "Sous zéro après un remboursement. Vos prochaines commandes le comblent.",
  vaultDefaultTitle: "Changer votre carte par défaut",
  vaultDefaultBody: "Entrez votre NIP pour faire de {card} votre carte par défaut.",
  vaultDefaultButton: "Mettre par défaut",
  vaultRemoveTitle: "Retirer cette carte ?",
  vaultRemoveBody: "Entrez votre NIP pour retirer {card} de votre coffre.",
  vaultRemoveButton: "Retirer la carte",
  vaultKeep: "La garder",
  vaultDefaultDone: "Votre carte par défaut est maintenant {card}.",
  vaultRemoved: "Nous avons retiré {card}.",
  vaultRemovedDefault:
    "Nous avons retiré {card}. Une autre carte est maintenant votre carte par défaut. Ouvrez votre coffre de nouveau pour voir laquelle.",
  vaultOpenHolds:
    "Les cartes ne peuvent pas être retirées pendant qu’une commande attend d’être débitée. Réessayez une fois qu’elle est terminée.",
  vaultCardGone: "Cette carte n’est plus dans votre coffre.",
  vaultCardGoneDefault:
    "Cette carte n’est plus dans votre coffre. Ouvrez votre coffre de nouveau pour voir quelle carte est maintenant par défaut.",
  vaultReadOnlyTitle: "Consultation seulement",
  vaultReadOnlyFrozen:
    "Votre compte est gelé, donc aucune carte ne peut être ajoutée, retirée ou changée. Répondez dans la conversation ou écrivez à support@heydovo.com.",
  vaultReadOnlyHold:
    "Pour votre sécurité, aucune carte ne peut être ajoutée, retirée ou changée pendant 24\u00a0heures après une réinitialisation du NIP.",
  vaultAddTitle: "Ajouter une carte",
  vaultAddBody: "Entrez votre NIP, puis les données de votre carte.",
  vaultCardHeading: "Nouvelle carte",
  vaultCardNote:
    "Les données de votre carte vont directement à Stripe, qui les conserve. Hey Dovo ne les voit jamais.",
  vaultSaveCard: "Enregistrer la carte",
  vaultSaveFailed: "La carte n’a pas été enregistrée. Vérifiez vos informations et réessayez.",
  vaultAddingTitle: "Ajout de votre carte",
  vaultAddingBody:
    "Elle apparaîtra dans votre coffre d’ici une minute. Sinon, demandez à Dovo dans la conversation.",
  vaultLockedBody:
    "Trop d’essais incorrects. Demandez à Dovo dans la conversation de réinitialiser votre NIP, puis ouvrez votre coffre de nouveau.",
  vaultResetRequiredBody:
    "Pour votre sécurité, choisissez d’abord un nouveau NIP. Demandez un lien de réinitialisation à Dovo dans la conversation, puis ouvrez votre coffre de nouveau.",
  vaultClosedTitle: "Votre coffre n’est pas disponible pour le moment",
  vaultClosedBody:
    "Vous pouvez quand même payer une commande avec un lien de paiement unique : demandez-le simplement à Dovo dans la conversation.",
  vaultReloadTitle: "Ouvrez votre coffre de nouveau",
  vaultReloadBody:
    "Si vous venez d’ajouter une carte, elle apparaît dans votre coffre d’ici une minute. Pour la voir, ouvrez de nouveau le lien que Dovo vous a texté, ou demandez-en un nouveau.",

  status_DRAFT: "Brouillon",
  status_SUMMARY_SHOWN: "Résumé affiché",
  status_AWAITING_PAYMENT: "En attente du paiement",
  status_CONFIRMED: "Confirmée",
  status_ACCEPTED: "Acceptée par le commerce",
  status_PREPARING: "En préparation",
  status_READY: "Prête",
  status_COURIER_ASSIGNED: "Livreur en route vers le commerce",
  status_PICKED_UP: "En route vers vous",
  status_DELIVERED: "Livrée",
  status_READY_FOR_PICKUP: "Prête pour le ramassage",
  status_COLLECTED: "Ramassée",
  status_COMPLETED: "Terminée",
  status_EXPIRED: "Expirée",
  status_FAILED: "N’a pas abouti",
  status_DECLINED: "Refusée par le commerce",
  status_AUTO_CANCELLED: "Annulée automatiquement",
  status_CANCELLED: "Annulée",
  status_DELIVERY_FAILED: "Livraison échouée",
  status_UNCLAIMED: "Non ramassée",
  status_BOOKED: "Réservé",
  status_ON_THE_WAY: "En route",
  status_STARTED: "Commencé",
  status_FINAL_QUOTE_PENDING: "Prix final à approuver",
  status_FINAL_APPROVED: "Prix final approuvé",
  status_DONE: "Terminé",
  status_CANCELLED_LATE: "Annulé tardivement",
  status_VENDOR_CANCELLED: "Annulé par le professionnel",
  status_NO_SHOW: "Rendez-vous manqué",
};

export const MESSAGES: Readonly<Record<Locale, Messages>> = { en, fr };

/** Puts values into `{name}` placeholders; an unknown placeholder is left as it is. */
export function fill(text: string, values: Readonly<Record<string, string>>): string {
  return text.replace(/\{(\w+)\}/g, (whole, name: string) => values[name] ?? whole);
}

/** The legal pages on the public website (apps/website), in the page's language. */
export function legalHref(page: "terms" | "privacy" | "refunds", locale: Locale): string {
  return `https://www.heydovo.com${locale === "fr" ? "/fr" : ""}/${page}`;
}
