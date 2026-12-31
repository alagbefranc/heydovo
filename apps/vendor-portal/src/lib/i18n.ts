/**
 * Every word the vendor portal shows, in English and French (test/i18n.test.ts keeps the keys and
 * placeholders equal). French puts U+00A0 before ? ! : ; (packages/ui fonts have no U+202F). The
 * French copy is a draft for the native-speaker check (docs/design/VENDOR_PORTAL.md, Q16 of the
 * direction).
 */

export const LANGS = ["en", "fr"] as const;
export type Lang = (typeof LANGS)[number];

export function isLang(value: unknown): value is Lang {
  return value === "en" || value === "fr";
}

const NBSP = " ";

const en = {
  languageLabel: "Language",
  skipToContent: "Skip to content",

  // Sign in: (a) the email, (b) the password, (c) the code; one plain question per screen
  signInTitle: "What's your email?",
  emailLabel: "Email",
  continueButton: "Continue",
  passwordTitle: "Enter your password",
  changeEmail: "Change",
  changeEmailLabel: "Change email",
  passwordLabel: "Password",
  signInButton: "Sign in",
  trouble: "Trouble signing in? Write to",

  // Two-step code
  codeTitle: "Enter the 6\u2011digit code from your authenticator app",
  codeLabel: "6\u2011digit code",
  codeHint: "The code changes every 30 seconds.",
  verifyButton: "Verify code",
  otherAccount: "Use another account",
  lostDevice:
    "Lost your phone or authenticator? Support checks it's you before two-step sign-in is reset. Write to",

  // A fresh code while signed in (D-249), over the page that needs it
  stepUpTitle: "Confirm it's you",
  stepUpBody: "You're signed in, but this step needs a fresh code from your authenticator app.",
  stepUpBusy:
    "Something from your portal is still being sent. Let it finish, then enter the newest code.",
  stepUpFailed: "We couldn't check that code. Enter the newest one to try again.",
  stepUpPaused: "Too many wrong codes. You're still signed in, and after {time} you can try again.",
  stepUpCancel: "Cancel",

  // Sign up (D-023, D-203): the email, a password, the emailed code, the authenticator app
  signUpLead: "New to Hey Dovo?",
  signUpLink: "Create your store account",
  signUpTitle: "Open your business on Hey Dovo",
  signUpLede: "Your neighbours order and book by text. You run it from here.",
  haveAccountLead: "Already have an account?",
  haveAccountLink: "Sign in",
  newPasswordTitle: "Create a password",
  newPasswordHint: "At least 12 characters. A few words you'll remember work well.",
  showPassword: "Show password",
  createAccountButton: "Create account",
  emailCodeTitle: "Enter the 6‑digit code we emailed you",
  emailCodeSent:
    "We emailed a code to this address, unless it already has an account. Nothing after a minute? Check your spam folder.",
  verifyEmailButton: "Verify email",
  resendCode: "Send a new code",
  resendDone: "A new code is on its way. Use the newest one.",
  signUpHelp: "Trouble creating your account? Write to",
  enrolTitle: "Set up your authenticator app",
  enrolLede:
    "Signing in takes a 6‑digit code from an authenticator app on your phone, such as Google Authenticator, Microsoft Authenticator or 1Password.",
  enrolScan: "1. Scan this code with the app",
  enrolQrAlt: "QR code to scan with your authenticator app",
  enrolKeyLead: "Can't scan it? Enter this key in the app:",
  enrolCopy: "Copy key",
  enrolCopied: "Key copied",
  enrolOpenApp: "On this phone? Open your authenticator app",
  enrolCodeLabel: "2. Enter the 6‑digit code the app shows",
  enrolButton: "Finish set-up",
  enrolLoading: "Getting your set-up code…",
  enrolFailed: "We couldn't start the set-up. Nothing has changed.",
  enrolKeep: "Keep the app: you'll need a new code each time you sign in. Lost it later? Write to",
  errPasswordShort: "Use at least 12 characters.",
  errWeakPassword:
    "Choose a different password: 12 to 72 characters, and not one that has appeared in a data breach.",
  errEnrolCode:
    "That code didn't work. Enter the newest one from the app. If this page was reloaded, the key changed: scan the code again.",
  errSignUpExpired:
    "This took too long to finish, and we can't complete it from here. Write to {email} and we'll finish setting up your account.",
  errEmailCode: "That code didn't work. Enter the one in our newest email, or send a new code.",
  errEmailCodeFormat: "Enter the 6 digits from our email.",
  errCaptchaSignUp: "We couldn't confirm you're a person. Try again.",
  askSignUp: "One quick check: tick the box to create your account.",
  askResend: "One quick check: tick the box to get your new code.",
  errSignUpUnavailable: "We can't create your account right now. Try again in a minute.",

  // Refusals
  errCredentials: "That email and password don't match. Check both and try again.",
  errCode: "That code didn't work. Codes change every 30 seconds, so enter the newest one.",
  errCodeFormat: "Enter the 6 digits from your authenticator app.",
  errFields: "Enter your email and password.",
  errEmail: "Enter your email address.",
  errEmailFormat: "That doesn't look like an email address. Check it and try again.",
  errPassword: "Enter your password.",
  errCaptcha: "We couldn't confirm this sign-in came from a person. Try again.",
  askSignIn: "One quick check: tick the box to finish signing in.",
  errCaptchaSilent: "A content or ad blocker, or a weak connection, can cause this.",
  errRateLimited: "Too many tries. Wait a few minutes, then try again.",
  errUnavailable: "We can't check your sign-in right now. Try again in a minute.",
  errNoFactor:
    "Two-step sign-in isn't set up for this account, so it can't open the portal. Write to {email} for help.",
  errSessionEnded: "That took too long. Sign in again.",

  // Why the sign-in page is showing
  noticeIdle: "You were signed out after 12 hours without activity.",
  noticeEnded: "Your session ended. Sign in again to continue.",
  noticeOut: "You're signed out.",
  noticeCodes: "That was 5 wrong codes, so we stopped there. Sign in again to get a fresh start.",
  lockedTitle: "Too many wrong codes",
  lockedHelp:
    "Your password is fine. Sign in again and enter the newest code from your app. Lost your authenticator? Write to",
  signInAgain: "Sign in again",
  noticeOutLocal:
    "You're signed out on this device. We couldn't reach our server to end the session there too; it ends on its own within 12 hours.",

  // Shell
  navLabel: "Portal",
  navOrders: "Orders",
  navJobs: "Jobs",
  navCalendar: "Calendar",
  signOut: "Sign out",
  signingOut: "Signing out…",

  // Landing
  welcomeTitle: "You're signed in",
  welcomeBody:
    "Code accepted. You stay signed in on this browser until 12 hours pass without activity.",
  loading: "Loading your store…",
  status_applied: "Application received",
  status_under_review: "Under review",
  status_approved: "Live",
  status_paused: "Paused by Hey Dovo",
  status_rejected: "Not approved",
  status_closed: "Closed",
  queueEmptyTitle: "Your orders will show here soon",
  queueEmptyBody:
    "Until then, keep running them by text: Dovo texts each new order to your phone, and you answer there.",
  pausedBody:
    "New orders are off while Hey Dovo looks into something. Write to {email} to talk to us.",
  rejectedBody: "Your application wasn't approved. Write to {email} if you have questions.",
  closedBody: "This store is closed on Hey Dovo. Write to {email} if this isn't right.",
  loadFailedTitle: "We can't reach your store right now",
  loadFailedBody: "Nothing has changed. Check your connection and try again.",
  tryAgain: "Try again",
  noStoreTitle: "This sign-in isn't linked to a store yet",
  noStoreBody:
    "If you've applied, we'll write when your store is ready. If you think this is wrong, write to {email}.",

  // Shell (GlossGenius pattern, D-180): only the pages that exist are in the menu
  navHome: "Home",
  navMore: "More",
  navMenu: "Menu",
  help: "Help",
  accountNew: "Your new business",
  pillPaused: "Paused",
  pillNotOpen: "Not open yet",

  pillClosed: "Closed now",
  pillOpenUntil: "Open until {time}",
  midnight: "midnight",

  // Home before opening (D-208): the checklist, then where the review stands
  homeWelcome: "Welcome",
  homeWelcomeName: "Welcome, {name}",
  step_progress: "Setup progress",
  stepsLeft_0: "You're all set. We'll take it from here.",
  stepsLeft_1: "One step left before you open",
  stepsLeft_2: "Two steps left before you open",
  stepsLeft_3: "Three steps left before you open",
  stepsLeft_4: "Four steps left before you open",
  stepsLeft_5: "Five steps left before you open",
  tag_almost: "Almost there",
  reviewTitle: "We're reviewing your business",
  reviewTitle_none: "We review every business before it opens",
  reviewTitle_rejected: "Your application wasn't approved",
  time_sent: "Sent",
  time_sent_none: "When you finish “Your business”",
  time_review: "In review",
  time_review_body: "Usually 1 to 2 business days",
  time_approved: "Approved",
  time_approved_body: "Then you can open",

  // Home once open (D-208)
  home_new_one: "1 new order to accept",
  home_new: "{count} new orders to accept",
  home_none: "No new orders right now",
  home_paused: "New orders are paused",
  seeNew: "See new orders",
  today: "Today",
  allOrders: "All orders",
  todayEmpty: "No orders yet today",
  week: "This week",
  weekSales: "Sales before tax, from finished orders",
  weekTax: "Tax collected",
  weekFee: "Hey Dovo fee",
  weekRefunds: "Refunds",
  weekEarned: "You earn",
  weekFailed: "We can't show this week's sales right now.",
  pause: "Pause new orders",
  pauseTitle: "Pause new orders?",
  pauseBody:
    "Customers can't order from you until you start again. Orders you already have stay as they are.",
  pauseConfirm: "Pause",
  pauseCancel: "Keep taking orders",
  resume: "Take new orders again",
  pausedToast: "New orders are paused",
  resumedToast: "You're taking new orders again",
  pauseRefused: "Only the store's owner or a manager can do this.",
  pauseUnsure: "We couldn't confirm that. Try again.",
  progressDone: "{done} of {total} done",
  step_business: "Your business",
  step_business_body: "Your name, legal details and address, so we can review your business.",
  step_business_body_store: "Your name, legal details and address, so we can review your store.",
  cta_business: "Set up",
  step_where: "Where and when",
  where_any_body: "Where you work and your hours.",
  where_store_body: "Pickup, delivery and the hours you're open.",
  where_food_body: "Pickup, delivery and your kitchen hours.",
  where_onsite_body: "The area you cover and your hours.",
  where_appointments_body: "Your address and opening hours.",
  cta_where: "Set your hours",
  cta_licence: "Add your licence",
  cta_payouts: "Set up payouts",
  // The people photos (D-207): what each shows, then its handwritten label
  alt_people_grocer: "Two grocers laughing together over a crate of fresh vegetables",
  alt_people_specialty:
    "A man hugging jars of spices and a woman holding up a jar of chilli paste, both laughing",
  alt_people_kitchen: "Two cooks laughing, holding out bowls of rice and grilled food",
  alt_people_trades: "Two tradespeople laughing, one with a red toolbox and one with a pipe wrench",
  alt_people_salon: "A hairdresser and her client laughing, the client touching her new haircut",
  alt_people_wellness:
    "A massage therapist with a towel and his client laughing, her hand on her loosened shoulder",
  alt_people_mechanic: "Two mechanics in coveralls laughing, one with a rag and one with a wrench",
  alt_people_selfie: "Co-workers squeezed together for a laughing selfie",
  tag_grocer: "Fresh today",
  tag_specialty: "Try this one",
  tag_kitchen: "Order's up",
  tag_trades: "On our way",
  tag_salon: "Booked for 2:30",
  tag_wellness: "Much better",
  tag_mechanic: "All fixed",
  tag_selfie: "We're open!",
  tag_done: "Nice work!",

  // The setup's opening page (D-207): three parts
  startTitle: "Three short parts, then you can open",
  startButton: "Get started",
  part_1: "Your business",
  part_1_body: "What you do, your name and where you are. We review it before you open.",
  part_2: "What you sell",
  part_2_body: "Your hours, and your first products or services.",
  part_3: "Getting paid",
  part_3_body: "Connect your bank through Stripe. This part opens soon.",

  offer_any: "What you offer",
  offer_any_body: "What customers can order or book with you.",
  offer_any_cta: "Add what you offer",
  offer_store_cta: "Add your products",
  offer_food_cta: "Add your menu",
  offer_onsite_cta: "Add your services",
  offer_appointments_cta: "Add your services",
  offer_store: "Your products",
  offer_store_body: "What customers can order from you.",
  offer_food: "Your menu",
  offer_food_body: "Your dishes, prices and how long each takes to prepare.",
  offer_onsite: "Your services",
  offer_onsite_body: "What you do, the area you travel to and your hours.",
  offer_appointments: "Your services",
  offer_appointments_body: "Each service's length and price, and who does it.",
  step_licence: "Your licence",
  step_licence_body:
    "Your liability insurance, and any licence or certificate you hold. We look at them when we review you.",
  bookingsSoonTitle: "Bookings open soon",
  bookingsSoonBody: "Set up your business now. We'll tell you when customers can book you.",
  step_payouts: "Getting paid",
  step_payouts_body: "Where we send your money. We use Stripe.",
  start: "Start",
  soon: "Coming soon",

  // Wizard step 1: your business (9970's full-screen pattern)
  wizTitle: "What's your business called?",
  wizWhereTitle: "Where are you?",
  wizProgress: "Step {n} of {total}",
  close: "Exit",
  saveExit: "Save and exit",
  saveExitShort: "Save and exit",
  groupLabel: "What do you do?",
  groupLede: "Pick the closest one. It sets up the right steps for you.",
  group_grocer: "Grocer",
  group_specialty: "Specialty store",
  group_restaurant: "Restaurant or cloud kitchen",
  group_home: "Home services",
  group_beauty: "Beauty and personal care",
  group_wellness: "Health and wellness",
  group_vehicle: "Vehicle services",
  group_other: "Something else",
  // Under the chips, for the chosen answer only (one short line, so step 1a fits a phone).
  hint_home: "Plumbing, electrical, roofing, cleaning and more.",
  hint_beauty: "Salons, barbers, nails, spas.",
  hint_wellness: "Med spas, massage.",
  hint_vehicle: "Mechanics, tires, detailing.",
  displayNameLabel: "Business name",
  displayNameHint: "The name customers see.",
  legalNameLabel: "Legal name",
  legalNameHint: "As registered. After you apply, it changes only through our review.",
  businessNumberLabel: "Business number",
  businessNumberTip: "The 9 digits from the CRA. It helps us check your application.",
  line1Label: "Street address",
  line2Label: "Unit or suite",
  cityLabel: "City",
  provinceLabel: "Province or territory",
  postalCodeLabel: "Postal code",
  back: "Back",
  next: "Next",
  errRequired: "Fill this in.",
  errGroup: "Choose what you do.",
  errProvince: "Choose your province or territory.",
  errPostalCode: "Enter a postal code like R3C 1A1.",
  errApplyFields: "Something in the form didn't go through. Check each field and try again.",
  errApplyCaptcha: "We couldn't confirm this came from a person. Try again.",
  askApply: "One quick check: tick the box to send us your business details.",
  errApplyConflict:
    "This sign-in already belongs to another store. Apply with a different email, or write to {email}.",
  errApplyUnavailable: "We couldn't send this right now. Nothing was lost: try again in a minute.",
  // The same failure a second time (D-206): ours to fix, and how support finds this try.
  errApplyOutage: "This is a problem on our side, not yours.",
  errApplyOutageRef:
    "Your answers are still here. Write to {email} and give us this reference so we can find it:",
  errApplyOutageHelp: "Your answers are still here. Write to {email} and we'll sort it out.",
  lockedCard: "After your business details",
  toastSaved: "Business details saved",
  doneTitle: "That's done",
  doneBody: "We're reviewing your business. You can open once you're approved.",
  doneButton: "Back to Get started",

  // Get started steps 2 to 4 (D-189)
  waysTitle_order: "How do customers get their order?",
  waysTitle_work: "Where do you do the work?",
  way_pickup: "Pickup",
  way_pickup_body: "Customers collect it at your address.",
  way_delivery: "Delivery",
  way_delivery_body: "Dovo books a courier to bring it to them.",
  way_yours: "At your place",
  way_yours_body: "Customers come to your address.",
  way_theirs: "At the customer's place",
  way_theirs_body: "You go to them.",
  errWays: "Turn on at least one.",
  prepLabel: "How long does an order take to get ready?",
  travelLabel: "How far will you travel?",
  errPrep: "Enter 5 to 240 minutes.",
  errTravel: "Enter 1 to 100 km.",
  hoursTitle_open: "When are you open?",
  hoursTitle_work: "When do you work?",
  day_0: "Sunday",
  day_1: "Monday",
  day_2: "Tuesday",
  day_3: "Wednesday",
  day_4: "Thursday",
  day_5: "Friday",
  day_6: "Saturday",
  // On the phone, beside two time pills (the full name stays the box's label).
  dayShort_0: "Sun",
  dayShort_1: "Mon",
  dayShort_2: "Tue",
  dayShort_3: "Wed",
  dayShort_4: "Thu",
  dayShort_5: "Fri",
  dayShort_6: "Sat",
  opensLabel: "{day} opens",
  closesLabel: "{day} closes",
  to: "to",
  closed: "Closed",
  errNoDays: "Choose at least one day.",
  errHoursOrder: "Close after you open.",
  itemName_product: "Product name",
  itemName_dish: "Dish name",
  itemName_service: "Service name",
  priceLabel: "Price",
  earnRate: "Our standard commission is {rate} of the price before tax.",
  earnLine: "You earn {amount} after our standard {rate} commission.",
  durationLabel: "Takes about",
  add: "Add",
  addedTitle: "Added",
  removeItem: "Remove {name}",
  errPrice: "Enter a price like 12.50.",
  errTooLong: "Keep it under 120 characters.",
  errNoItems: "Add at least one to continue.",
  savedTitle: "Kept for now",
  where_done_body:
    "Your store has your hours and how customers reach you. You can change them any time.",
  where_toast: "Saved to your store",
  where_on_store: "Saved to your store. Change anything, then press Next to update it.",
  where_not_saved:
    "We couldn't save this to your store. It's kept on this device, so press Next to try again.",
  where_kept: "Kept on this device, not on your store yet. Press Next to save it.",
  saved_catalogue_body: "We'll add your list to your store as soon as this step opens.",
  savedToast: "Saved on this device",
  savedCard: "Saved on this device",
  cta_edit: "Edit",
  payoutsTitle: "Where should we send your money?",
  payoutsBody: "We use Stripe to pay you. It takes about 5 minutes.",
  payoutsNeed: "Have your bank account details and a photo ID ready.",
  payoutsSoonTitle: "Payouts open soon",
  payoutsSoonBody:
    "We'll tell you here when you can connect your bank. Finish the other steps now.",
  payoutsButton: "Continue to Stripe",
  // The bank page (D-255): what the page knows is only that the person came back, never more.
  bankTitle: "Bank account",
  bankLead: "Where we send the money you earn.",
  payoutsSetUp: "Set it up on Stripe",
  payoutsStripeOnly: "You give them to Stripe, not to us.",
  payoutsBackTitle: "You're back from Stripe",
  payoutsBackBody:
    "If Stripe still needs something from you, its page says so. You can open it again to finish.",
  payoutsAgain: "Open Stripe again",
  payoutsExpiredTitle: "That Stripe page has expired",
  payoutsExpiredBody: "Open a new one to carry on.",
  // Where the set-up stands, as Stripe says it (D-256). Only "ready" may say that it is set up.
  payoutsNeedsTitle: "Stripe needs more from you",
  payoutsNeedsBody: "Stripe's page shows what's missing. Finish it there.",
  payoutsNeedsBy: "Stripe's page shows what's missing. Finish it there before {date}.",
  payoutsReviewTitle: "Stripe is checking your details",
  payoutsReviewBody:
    "There's nothing you need to do right now. If Stripe asks for more, you'll see it here.",
  payoutsReadyTitle: "Your bank account is set up",
  payoutsReadyBody: "Stripe has what it needs from you. There's nothing left to do here.",
  payoutsBlockedTitle: "Stripe can't pay this store as it is",
  payoutsBlockedBody: "Write to {email} and we'll look into it with you.",
  payoutsUnknownTitle: "We couldn't check with Stripe just now",
  payoutsUnknownBody: "Check again in a minute. You can still open Stripe.",
  payoutsCheck: "Check again",
  payoutsSupport: "Write to support",
  payoutsOwnerTitle: "Only the store's owner can set this up",
  payoutsOwnerBody: "Ask them to sign in and open this page.",
  payoutsClosedTitle: "This store is closed",
  payoutsClosedBody:
    "The store's bank account can't be changed here. Write to {email} if you have questions.",
  payoutsOpening: "Loading your bank account page",
  errPayoutsOwner: "This sign-in can't change where the store is paid. Only the store's owner can.",
  errPayoutsOpen: "We couldn't open Stripe right now. Try again in a minute.",
  errPayoutsRefused: "We can't open Stripe for this store right now.",
  errPayoutsHelp: "If it keeps happening, write to {email} and give us this reference:",
  licenceTitle: "Send your licence",
  licenceLede:
    "A photo or PDF of your liability insurance, and of any licence or certificate you hold. We look at them when we review your business.",
  docKindLabel: "What is it?",
  doc_licence: "Licence",
  doc_insurance: "Insurance",
  doc_id: "Photo ID",
  doc_business: "Business registration",
  expiryLabel: "Expiry date",
  fileLabel: "Your file",
  fileHint: "PDF, JPEG, PNG or HEIC, up to 10 MB.",
  filePlaceholder: "Choose a file or drop it here",
  sendFile: "Send",
  sentTitle: "What you sent",
  sentNow: "Sent: {kind}",
  kind_id: "Photo ID",
  kind_business_reg: "Business registration",
  kind_licence_electrical: "Electrical licence",
  kind_licence_gas: "Gas licence",
  kind_licence_plumbing: "Plumbing licence",
  kind_insurance_liability: "Insurance",
  kind_other: "Licence or other",
  kind_professional_licence: "Licence",
  finishFiles: "Done",
  docStatus_pending: "Waiting for review",
  docStatus_approved: "Approved",
  docStatus_rejected: "Not accepted",
  docStatus_expired: "Expired",
  expires: "Expires",
  download: "Download",
  downloadLabel: "Download {kind}",
  errKindNone: "Choose what the file is.",
  errFileNone: "Choose a file to send.",
  errFileEmpty: "That file is empty.",
  errFileTooBig: "That file is over 10 MB. Try a smaller one.",
  errFileType: "That isn't a PDF, JPEG, PNG or HEIC file.",
  errExpiryPast: "That date has passed. Send one that is still valid.",
  errDocumentInvalid: "We couldn't accept that file. Check it and try again.",
  errDocsQueue:
    "Too many tries for now. Wait a minute and send it again. If 20 files are already waiting for review, we'll look at those first.",
  errDocsOwner: "Only the business owner can send documents.",
  errDocsSend: "We couldn't send it. Press Send to try again.",
  errDownload: "We couldn't get that file. Try again.",
  licence_done_body: "We'll check what you sent and tell you if anything is missing.",
  licence_toast: "Sent for review",
  prov_AB: "Alberta",
  prov_BC: "British Columbia",
  prov_MB: "Manitoba",
  prov_NB: "New Brunswick",
  prov_NL: "Newfoundland and Labrador",
  prov_NS: "Nova Scotia",
  prov_NT: "Northwest Territories",
  prov_NU: "Nunavut",
  prov_ON: "Ontario",
  prov_PE: "Prince Edward Island",
  prov_QC: "Quebec",
  prov_SK: "Saskatchewan",
  prov_YT: "Yukon",
};

export type Messages = typeof en;

const fr: Messages = {
  languageLabel: "Langue",
  skipToContent: "Aller au contenu",

  signInTitle: `Quel est votre courriel${NBSP}?`,
  emailLabel: "Courriel",
  continueButton: "Continuer",
  passwordTitle: "Entrez votre mot de passe",
  changeEmail: "Modifier",
  changeEmailLabel: "Modifier le courriel",
  passwordLabel: "Mot de passe",
  signInButton: "Se connecter",
  trouble: `Un problème pour vous connecter${NBSP}? Écrivez à`,

  codeTitle: "Entrez le code à 6 chiffres de votre application d'authentification",
  codeLabel: "Code à 6 chiffres",
  codeHint: "Le code change toutes les 30 secondes.",
  verifyButton: "Vérifier le code",
  otherAccount: "Utiliser un autre compte",
  lostDevice: `Téléphone ou application d'authentification perdu${NBSP}? Le soutien confirme votre identité avant de réinitialiser la connexion en deux étapes. Écrivez à`,

  stepUpTitle: "Confirmez votre identité",
  stepUpBody:
    "Vous êtes connecté, mais cette étape demande un nouveau code de votre application d'authentification.",
  stepUpBusy:
    "Un envoi est encore en cours dans votre portail. Laissez-le se terminer, puis entrez le code le plus récent.",
  stepUpFailed: "Nous n'avons pas pu vérifier ce code. Entrez le plus récent pour réessayer.",
  stepUpPaused:
    "Trop de codes erronés. Vous êtes toujours connecté, et après {time} vous pourrez réessayer.",
  stepUpCancel: "Annuler",

  signUpLead: `Nouveau sur Hey Dovo${NBSP}?`,
  signUpLink: "Créez le compte de votre commerce",
  signUpTitle: "Ouvrez votre commerce sur Hey Dovo",
  signUpLede: "Vos voisins commandent et réservent par texto. Vous gérez tout ici.",
  haveAccountLead: `Vous avez déjà un compte${NBSP}?`,
  haveAccountLink: "Se connecter",
  newPasswordTitle: "Créez un mot de passe",
  newPasswordHint: "Au moins 12 caractères. Quelques mots faciles à retenir conviennent bien.",
  showPassword: "Afficher le mot de passe",
  createAccountButton: "Créer le compte",
  emailCodeTitle: "Entrez le code à 6 chiffres envoyé par courriel",
  emailCodeSent: `Nous avons envoyé un code à cette adresse, sauf si elle a déjà un compte. Rien après une minute${NBSP}? Vérifiez vos courriels indésirables.`,
  verifyEmailButton: "Vérifier le courriel",
  resendCode: "Envoyer un nouveau code",
  resendDone: "Un nouveau code est en route. Utilisez le plus récent.",
  signUpHelp: `Un problème pour créer votre compte${NBSP}? Écrivez à`,
  enrolTitle: "Configurez votre application d'authentification",
  enrolLede:
    "Pour vous connecter, il faut un code à 6 chiffres d'une application d'authentification sur votre téléphone, comme Google Authenticator, Microsoft Authenticator ou 1Password.",
  enrolScan: "1. Balayez ce code avec l'application",
  enrolQrAlt: "Code QR à balayer avec votre application d'authentification",
  enrolKeyLead: `Impossible de le balayer${NBSP}? Entrez cette clé dans l'application${NBSP}:`,
  enrolCopy: "Copier la clé",
  enrolCopied: "Clé copiée",
  enrolOpenApp: `Sur ce téléphone${NBSP}? Ouvrez votre application d'authentification`,
  enrolCodeLabel: "2. Entrez le code à 6 chiffres affiché par l'application",
  enrolButton: "Terminer la configuration",
  enrolLoading: "Préparation de votre code de configuration…",
  enrolFailed: "Nous n'avons pas pu démarrer la configuration. Rien n'a changé.",
  enrolKeep: `Gardez l'application${NBSP}: il vous faudra un nouveau code à chaque connexion. Vous la perdez plus tard${NBSP}? Écrivez à`,
  errPasswordShort: "Utilisez au moins 12 caractères.",
  errWeakPassword: `Choisissez un autre mot de passe${NBSP}: de 12 à 72 caractères, et pas un mot de passe paru dans une fuite de données.`,
  errEnrolCode: `Ce code n'a pas fonctionné. Entrez le plus récent de l'application. Si cette page a été rechargée, la clé a changé${NBSP}: balayez le code de nouveau.`,
  errSignUpExpired:
    "Cela a pris trop de temps, et nous ne pouvons pas terminer d'ici. Écrivez à {email} et nous finirons de configurer votre compte.",
  errEmailCode:
    "Ce code n'a pas fonctionné. Entrez celui de notre courriel le plus récent, ou envoyez un nouveau code.",
  errEmailCodeFormat: "Entrez les 6 chiffres de notre courriel.",
  errCaptchaSignUp: "Nous n'avons pas pu confirmer que vous êtes une personne. Réessayez.",
  askSignUp: "Petite vérification\u00a0: cochez la case pour créer votre compte.",
  askResend: "Petite vérification\u00a0: cochez la case pour recevoir un nouveau code.",
  errSignUpUnavailable:
    "Nous ne pouvons pas créer votre compte pour le moment. Réessayez dans une minute.",

  errCredentials:
    "Ce courriel et ce mot de passe ne correspondent pas. Vérifiez les deux et réessayez.",
  errCode: `Ce code n'a pas fonctionné. Les codes changent toutes les 30 secondes${NBSP}: entrez le plus récent.`,
  errCodeFormat: "Entrez les 6 chiffres de votre application d'authentification.",
  errFields: "Entrez votre courriel et votre mot de passe.",
  errEmail: "Entrez votre adresse courriel.",
  errEmailFormat: "Cette adresse courriel semble incomplète. Vérifiez-la et réessayez.",
  errPassword: "Entrez votre mot de passe.",
  errCaptcha: "Nous n'avons pas pu confirmer que cette connexion vient d'une personne. Réessayez.",
  askSignIn: "Petite vérification\u00a0: cochez la case pour terminer la connexion.",
  errCaptchaSilent:
    "Un bloqueur de contenu ou de publicités, ou une connexion faible, peut en être la cause.",
  errRateLimited: "Trop d'essais. Attendez quelques minutes, puis réessayez.",
  errUnavailable:
    "Nous ne pouvons pas vérifier votre connexion pour le moment. Réessayez dans une minute.",
  errNoFactor:
    "La connexion en deux étapes n'est pas configurée pour ce compte, qui ne peut donc pas ouvrir le portail. Écrivez à {email} pour obtenir de l'aide.",
  errSessionEnded: "Le délai est dépassé. Connectez-vous de nouveau.",

  noticeIdle: `Vous avez été déconnecté après 12${NBSP}heures sans activité.`,
  noticeEnded: "Votre session a pris fin. Connectez-vous de nouveau pour continuer.",
  noticeOut: "Vous êtes déconnecté.",
  noticeCodes: `Cinq codes erronés${NBSP}: nous nous sommes arrêtés là. Connectez-vous de nouveau pour repartir à zéro.`,
  lockedTitle: "Trop de codes erronés",
  lockedHelp: `Votre mot de passe est bon. Connectez-vous de nouveau et entrez le code le plus récent de votre application. Application d'authentification perdue${NBSP}? Écrivez à`,
  signInAgain: "Se connecter de nouveau",
  noticeOutLocal: `Vous êtes déconnecté sur cet appareil. Nous n'avons pas pu joindre notre serveur pour fermer la session de son côté${NBSP}; elle prendra fin d'elle-même d'ici 12${NBSP}heures.`,

  navLabel: "Portail",
  navOrders: "Commandes",
  navJobs: "Travaux",
  navCalendar: "Agenda",
  signOut: "Se déconnecter",
  signingOut: "Déconnexion…",

  welcomeTitle: "Vous êtes connecté",
  welcomeBody: `Code accepté. Vous restez connecté sur ce navigateur jusqu'à 12${NBSP}heures sans activité.`,
  loading: "Chargement de votre commerce…",
  status_applied: "Demande reçue",
  status_under_review: "En cours d'examen",
  status_approved: "En ligne",
  status_paused: "En pause par Hey Dovo",
  status_rejected: "Non approuvé",
  status_closed: "Fermé",
  queueEmptyTitle: "Vos commandes s'afficheront ici bientôt",
  queueEmptyBody: `D'ici là, continuez par texto${NBSP}: Dovo texte chaque nouvelle commande à votre téléphone, et vous répondez là.`,
  pausedBody:
    "Les nouvelles commandes sont arrêtées pendant que Hey Dovo vérifie quelque chose. Écrivez à {email} pour nous parler.",
  rejectedBody:
    "Votre demande n'a pas été approuvée. Écrivez à {email} si vous avez des questions.",
  closedBody: "Ce commerce est fermé sur Hey Dovo. Écrivez à {email} si ce n'est pas exact.",
  loadFailedTitle: "Nous ne pouvons pas joindre votre commerce pour le moment",
  loadFailedBody: "Rien n'a changé. Vérifiez votre connexion et réessayez.",
  tryAgain: "Réessayer",
  noStoreTitle: "Cette connexion n'est encore liée à aucun commerce",
  noStoreBody:
    "Si vous avez fait une demande, nous vous écrirons quand votre commerce sera prêt. Si vous pensez qu'il s'agit d'une erreur, écrivez à {email}.",

  navHome: "Accueil",
  navMore: "Plus",
  navMenu: "Menu",
  help: "Aide",
  accountNew: "Votre nouvelle entreprise",
  pillPaused: "En pause",
  pillNotOpen: "Pas encore ouvert",

  pillClosed: "Fermé en ce moment",
  pillOpenUntil: "Ouvert jusqu'à {time}",
  midnight: "minuit",

  homeWelcome: "Bienvenue",
  homeWelcomeName: "Bienvenue, {name}",
  step_progress: "Progression",
  stepsLeft_0: "Tout est prêt. Nous nous occupons du reste.",
  stepsLeft_1: "Plus qu'une étape avant d'ouvrir",
  stepsLeft_2: "Plus que deux étapes avant d'ouvrir",
  stepsLeft_3: "Plus que trois étapes avant d'ouvrir",
  stepsLeft_4: "Plus que quatre étapes avant d'ouvrir",
  stepsLeft_5: "Plus que cinq étapes avant d'ouvrir",
  tag_almost: "Presque prêt",
  reviewTitle: "Nous examinons votre entreprise",
  reviewTitle_none: "Nous examinons chaque entreprise avant son ouverture",
  reviewTitle_rejected: "Votre demande n'a pas été approuvée",
  time_sent: "Envoyée",
  time_sent_none: `Quand vous aurez terminé «${NBSP}Votre entreprise${NBSP}»`,
  time_review: "En cours d'examen",
  time_review_body: "Généralement 1 à 2 jours ouvrables",
  time_approved: "Approuvée",
  time_approved_body: "Vous pourrez alors ouvrir",

  home_new_one: "1 nouvelle commande à accepter",
  home_new: "{count} nouvelles commandes à accepter",
  home_none: "Aucune nouvelle commande pour le moment",
  home_paused: "Les nouvelles commandes sont en pause",
  seeNew: "Voir les nouvelles commandes",
  today: "Aujourd'hui",
  allOrders: "Toutes les commandes",
  todayEmpty: "Aucune commande aujourd'hui",
  week: "Cette semaine",
  weekSales: "Ventes avant taxes, des commandes terminées",
  weekTax: "Taxes perçues",
  weekFee: "Frais de Hey Dovo",
  weekRefunds: "Remboursements",
  weekEarned: "Vous gagnez",
  weekFailed: "Nous ne pouvons pas afficher les ventes de la semaine pour le moment.",
  pause: "Mettre les commandes en pause",
  pauseTitle: `Mettre les nouvelles commandes en pause${NBSP}?`,
  pauseBody:
    "Les clients ne pourront plus commander chez vous jusqu'à ce que vous repreniez. Les commandes que vous avez déjà ne changent pas.",
  pauseConfirm: "Mettre en pause",
  pauseCancel: "Continuer à recevoir",
  resume: "Reprendre les commandes",
  pausedToast: "Les nouvelles commandes sont en pause",
  resumedToast: "Vous recevez de nouveau des commandes",
  pauseRefused: "Seul le propriétaire du commerce ou un gérant peut le faire.",
  pauseUnsure: "Nous n'avons pas pu le confirmer. Réessayez.",
  progressDone: "{done} sur {total} terminées",
  step_business: "Votre entreprise",
  step_business_body:
    "Votre nom, vos renseignements légaux et votre adresse, pour que nous examinions votre entreprise.",
  step_business_body_store:
    "Votre nom, vos renseignements légaux et votre adresse, pour que nous examinions votre commerce.",
  cta_business: "Configurer",
  where_any_body: "Où vous travaillez et vos heures.",
  where_food_body: "Cueillette, livraison et les heures de votre cuisine.",
  where_onsite_body: "Le secteur que vous desservez et vos heures.",
  where_appointments_body: "Votre adresse et vos heures d'ouverture.",
  cta_where: "Fixer vos heures",
  cta_licence: "Ajouter votre permis",
  cta_payouts: "Activer les versements",
  alt_people_grocer: "Deux épiciers qui rient ensemble autour d'une caisse de légumes frais",
  alt_people_specialty:
    "Un homme qui serre des pots d'épices et une femme qui montre un pot de pâte de piment, tous deux riant",
  alt_people_kitchen: "Deux cuisiniers qui rient en tendant des bols de riz et de grillades",
  alt_people_trades:
    "Un homme avec un coffre à outils rouge et une femme avec une clé à tuyau, en vêtements de travail, qui rient",
  alt_people_salon: "Une coiffeuse et sa cliente qui rient, la cliente touche sa nouvelle coupe",
  alt_people_wellness:
    "Un massothérapeute avec une serviette et sa cliente qui rient, la main de celle-ci sur son épaule détendue",
  alt_people_mechanic:
    "Une mécanicienne avec un chiffon et un mécanicien avec une clé, en combinaison, qui rient",
  alt_people_selfie: "Des collègues serrés les uns contre les autres pour un égoportrait, en riant",
  tag_grocer: "Frais du jour",
  tag_specialty: "Goûtez ça",
  tag_kitchen: "C'est prêt",
  tag_trades: "On arrive",
  tag_salon: `Réservé à 14${NBSP}h${NBSP}30`,
  tag_wellness: "Ça va mieux",
  tag_mechanic: "C'est réparé",
  tag_selfie: `On est ouverts${NBSP}!`,
  tag_done: `Bien joué${NBSP}!`,

  startTitle: "Trois courtes parties, puis vous pourrez ouvrir",
  startButton: "Commencer",
  part_1: "Votre entreprise",
  part_1_body:
    "Ce que vous faites, votre nom et votre adresse. Nous l'examinons avant l'ouverture.",
  part_2: "Ce que vous vendez",
  part_2_body: "Vos heures, et vos premiers produits ou services.",
  part_3: "Être payé",
  part_3_body: "Reliez votre banque avec Stripe. Cette partie ouvre bientôt.",

  step_where: "Où et quand",
  where_store_body: "Cueillette, livraison et vos heures d'ouverture.",
  offer_any: "Ce que vous offrez",
  offer_any_body: "Ce que les clients peuvent vous commander ou réserver.",
  offer_any_cta: "Ajouter votre offre",
  offer_store_cta: "Ajouter vos produits",
  offer_food_cta: "Ajouter votre menu",
  offer_onsite_cta: "Ajouter vos services",
  offer_appointments_cta: "Ajouter vos services",
  offer_store: "Vos produits",
  offer_store_body: "Ce que les clients peuvent vous commander.",
  offer_food: "Votre menu",
  offer_food_body: "Vos plats, leurs prix et le temps de préparation de chacun.",
  offer_onsite: "Vos services",
  offer_onsite_body: "Ce que vous faites, le secteur où vous vous déplacez et vos heures.",
  offer_appointments: "Vos services",
  offer_appointments_body: "La durée et le prix de chaque service, et qui le donne.",
  step_licence: "Votre permis",
  step_licence_body:
    "Votre assurance responsabilité, et tout permis ou certificat que vous détenez. Nous les regardons à l'examen.",
  bookingsSoonTitle: "Les réservations ouvrent bientôt",
  bookingsSoonBody:
    "Préparez votre entreprise dès maintenant. Nous vous dirons quand les clients pourront réserver.",
  step_payouts: "Être payé",
  step_payouts_body: "Où nous versons votre argent. Nous utilisons Stripe.",
  start: "Commencer",
  soon: "Bientôt offert",

  wizTitle: `Comment s'appelle votre entreprise${NBSP}?`,
  wizWhereTitle: "Où êtes-vous\u00a0?",
  wizProgress: "Étape {n} sur {total}",
  close: "Quitter",
  saveExit: "Enregistrer et quitter",
  saveExitShort: "Enregistrer",
  groupLabel: `Que faites-vous${NBSP}?`,
  groupLede: "Choisissez ce qui s'en rapproche le plus. Les bonnes étapes suivront.",
  group_grocer: "Épicerie",
  group_specialty: "Commerce spécialisé",
  group_restaurant: "Restaurant ou cuisine virtuelle",
  group_home: "Services à domicile",
  group_beauty: "Beauté et soins personnels",
  group_wellness: "Santé et bien-être",
  group_vehicle: "Services automobiles",
  group_other: "Autre chose",
  hint_home: "Plomberie, électricité, toiture, ménage et plus.",
  hint_beauty: "Salons, barbiers, ongles, spas.",
  hint_wellness: "Cliniques esthétiques, massothérapie.",
  hint_vehicle: "Mécanique, pneus, esthétique automobile.",
  displayNameLabel: "Nom de l'entreprise",
  displayNameHint: "Le nom que voient les clients.",
  legalNameLabel: "Nom légal",
  legalNameHint: "Tel qu'enregistré. Ensuite, il change seulement après notre examen.",
  businessNumberLabel: "Numéro d'entreprise",
  businessNumberTip: "Les 9 chiffres de l'ARC. Il nous aide à vérifier votre demande.",
  line1Label: "Adresse",
  line2Label: "Appartement ou bureau",
  cityLabel: "Ville",
  provinceLabel: "Province ou territoire",
  postalCodeLabel: "Code postal",
  back: "Retour",
  next: "Suivant",
  errRequired: "Remplissez ce champ.",
  errGroup: "Choisissez ce que vous faites.",
  errProvince: "Choisissez votre province ou territoire.",
  errPostalCode: "Entrez un code postal comme R3C 1A1.",
  errApplyFields: "Une partie du formulaire n'est pas passée. Vérifiez chaque champ et réessayez.",
  errApplyCaptcha:
    "Nous n'avons pas pu confirmer que cette demande vient d'une personne. Réessayez.",
  askApply:
    "Petite vérification\u00a0: cochez la case pour nous envoyer les renseignements sur votre entreprise.",
  errApplyConflict:
    "Cette connexion appartient déjà à un autre commerce. Faites votre demande avec un autre courriel, ou écrivez à {email}.",
  errApplyUnavailable: `Nous n'avons pas pu l'envoyer pour le moment. Rien n'est perdu${NBSP}: réessayez dans une minute.`,
  errApplyOutage: "Le problème vient de notre côté, pas du vôtre.",
  errApplyOutageRef: `Vos réponses sont toujours ici. Écrivez à {email} et donnez-nous cette référence pour que nous la retrouvions${NBSP}:`,
  errApplyOutageHelp: "Vos réponses sont toujours ici. Écrivez à {email} et nous nous en occupons.",
  lockedCard: "Après les renseignements de l'entreprise",
  toastSaved: "Renseignements de l'entreprise enregistrés",
  doneTitle: "C'est fait",
  doneBody: "Nous examinons votre entreprise. Vous pourrez ouvrir une fois approuvée.",
  doneButton: "Retour à Pour commencer",

  // Pour commencer, étapes 2 à 4 (D-189)
  waysTitle_order: `Comment les clients reçoivent-ils leur commande${NBSP}?`,
  waysTitle_work: `Où travaillez-vous${NBSP}?`,
  way_pickup: "Cueillette",
  way_pickup_body: "Les clients la récupèrent à votre adresse.",
  way_delivery: "Livraison",
  way_delivery_body: "Dovo réserve un livreur pour la leur apporter.",
  way_yours: "Chez vous",
  way_yours_body: "Les clients viennent à votre adresse.",
  way_theirs: "Chez le client",
  way_theirs_body: "Vous allez chez eux.",
  errWays: "Activez au moins une option.",
  prepLabel: `Combien de temps pour préparer une commande${NBSP}?`,
  travelLabel: `Jusqu'où vous déplacez-vous${NBSP}?`,
  errPrep: "Entrez de 5 à 240 minutes.",
  errTravel: "Entrez de 1 à 100 km.",
  hoursTitle_open: `Quand êtes-vous ouvert${NBSP}?`,
  hoursTitle_work: `Quand travaillez-vous${NBSP}?`,
  day_0: "Dimanche",
  day_1: "Lundi",
  day_2: "Mardi",
  day_3: "Mercredi",
  day_4: "Jeudi",
  day_5: "Vendredi",
  day_6: "Samedi",
  dayShort_0: "dim.",
  dayShort_1: "lun.",
  dayShort_2: "mar.",
  dayShort_3: "mer.",
  dayShort_4: "jeu.",
  dayShort_5: "ven.",
  dayShort_6: "sam.",
  opensLabel: "{day}, ouverture",
  closesLabel: "{day}, fermeture",
  to: "à",
  closed: "Fermé",
  errNoDays: "Choisissez au moins un jour.",
  errHoursOrder: "Fermez après l'ouverture.",
  itemName_product: "Nom du produit",
  itemName_dish: "Nom du plat",
  itemName_service: "Nom du service",
  priceLabel: "Prix",
  earnRate: "Notre commission standard est de {rate} du prix avant taxes.",
  earnLine: "Vous recevez {amount} après notre commission standard de {rate}.",
  durationLabel: "Durée environ",
  add: "Ajouter",
  addedTitle: "Ajoutés",
  removeItem: "Retirer {name}",
  errPrice: "Entrez un prix comme 12,50.",
  errTooLong: "Moins de 120 caractères, s'il vous plaît.",
  errNoItems: "Ajoutez-en au moins un pour continuer.",
  savedTitle: "Gardé pour l'instant",
  where_done_body:
    "Votre commerce a vos heures et la façon dont les clients vous joignent. Vous pouvez les changer à tout moment.",
  where_toast: "Enregistré dans votre commerce",
  where_on_store:
    "Enregistré dans votre commerce. Changez ce que vous voulez, puis appuyez sur Suivant pour le mettre à jour.",
  where_not_saved: `Nous n'avons pas pu enregistrer ceci dans votre commerce. C'est gardé sur cet appareil${NBSP}: appuyez sur Suivant pour réessayer.`,
  where_kept:
    "Gardé sur cet appareil, pas encore dans votre commerce. Appuyez sur Suivant pour l'enregistrer.",
  saved_catalogue_body: "Nous ajouterons votre liste à votre commerce dès que cette étape ouvrira.",
  savedToast: "Enregistré sur cet appareil",
  savedCard: "Enregistré sur cet appareil",
  cta_edit: "Modifier",
  payoutsTitle: `Où devons-nous verser votre argent${NBSP}?`,
  payoutsBody: "Nous utilisons Stripe pour vous payer. Cela prend environ 5 minutes.",
  payoutsNeed: "Ayez sous la main vos coordonnées bancaires et une pièce d'identité avec photo.",
  payoutsSoonTitle: "Les versements ouvrent bientôt",
  payoutsSoonBody:
    "Nous vous le dirons ici quand vous pourrez relier votre banque. Terminez les autres étapes dès maintenant.",
  payoutsButton: "Continuer vers Stripe",
  bankTitle: "Compte bancaire",
  bankLead: "Où nous versons l'argent que vous gagnez.",
  payoutsSetUp: "Configurez-le sur Stripe",
  payoutsStripeOnly: "Vous les donnez à Stripe, pas à nous.",
  payoutsBackTitle: "Vous êtes de retour de Stripe",
  payoutsBackBody:
    "S'il manque encore quelque chose à Stripe, sa page vous le dit. Vous pouvez la rouvrir pour terminer.",
  payoutsAgain: "Rouvrir Stripe",
  payoutsExpiredTitle: "Cette page de Stripe a expiré",
  payoutsExpiredBody: "Ouvrez-en une nouvelle pour continuer.",
  payoutsNeedsTitle: "Stripe attend encore quelque chose de vous",
  payoutsNeedsBody: "La page de Stripe indique ce qui manque. Terminez-y la configuration.",
  payoutsNeedsBy:
    "La page de Stripe indique ce qui manque. Terminez-y la configuration avant le {date}.",
  payoutsReviewTitle: "Stripe vérifie vos renseignements",
  payoutsReviewBody:
    "Vous n'avez rien à faire pour le moment. Si Stripe demande autre chose, vous le verrez ici.",
  payoutsReadyTitle: "Votre compte bancaire est configuré",
  payoutsReadyBody: "Stripe a ce qu'il lui faut. Il ne vous reste rien à faire ici.",
  payoutsBlockedTitle: "Stripe ne peut pas payer ce commerce tel quel",
  payoutsBlockedBody: "Écrivez à {email} et nous regarderons cela avec vous.",
  payoutsUnknownTitle: "Impossible de vérifier auprès de Stripe pour le moment",
  payoutsUnknownBody: "Vérifiez à nouveau dans une minute. Vous pouvez toujours ouvrir Stripe.",
  payoutsCheck: "Vérifier à nouveau",
  payoutsSupport: "Écrire au soutien",
  payoutsOwnerTitle: "Seul le propriétaire du commerce peut configurer les versements",
  payoutsOwnerBody: "Demandez-lui de se connecter et d'ouvrir cette page.",
  payoutsClosedTitle: "Ce commerce est fermé",
  payoutsClosedBody:
    "Le compte bancaire du commerce ne peut pas être modifié ici. Écrivez à {email} si vous avez des questions.",
  payoutsOpening: "Chargement de la page du compte bancaire",
  errPayoutsOwner:
    "Cette connexion ne permet pas de changer où le commerce est payé. Seul le propriétaire du commerce peut le faire.",
  errPayoutsOpen: "Impossible d'ouvrir Stripe pour le moment. Réessayez dans une minute.",
  errPayoutsRefused: "Impossible d'ouvrir Stripe pour ce commerce pour le moment.",
  errPayoutsHelp: `Si cela se reproduit, écrivez à {email} et donnez-nous cette référence${NBSP}:`,
  licenceTitle: "Envoyez votre permis",
  licenceLede:
    "Une photo ou un PDF de votre assurance responsabilité, et de tout permis ou certificat que vous détenez. Nous les regardons quand nous examinons votre entreprise.",
  docKindLabel: `De quoi s'agit-il${NBSP}?`,
  doc_licence: "Permis",
  doc_insurance: "Assurance",
  doc_id: "Pièce d'identité",
  doc_business: "Enregistrement d'entreprise",
  expiryLabel: "Date d'expiration",
  fileLabel: "Votre fichier",
  fileHint: "PDF, JPEG, PNG ou HEIC, jusqu'à 10 Mo.",
  filePlaceholder: "Choisissez un fichier ou déposez-le ici",
  sendFile: "Envoyer",
  sentTitle: "Ce que vous avez envoyé",
  sentNow: `Envoyé${NBSP}: {kind}`,
  kind_id: "Pièce d'identité",
  kind_business_reg: "Enregistrement d'entreprise",
  kind_licence_electrical: "Permis d'électricien",
  kind_licence_gas: "Permis de gaz",
  kind_licence_plumbing: "Permis de plomberie",
  kind_insurance_liability: "Assurance",
  kind_other: "Permis ou autre",
  kind_professional_licence: "Permis",
  finishFiles: "Terminé",
  docStatus_pending: "En attente de vérification",
  docStatus_approved: "Approuvé",
  docStatus_rejected: "Refusé",
  docStatus_expired: "Expiré",
  expires: "Expire le",
  download: "Télécharger",
  downloadLabel: "Télécharger {kind}",
  errKindNone: "Choisissez de quoi il s'agit.",
  errFileNone: "Choisissez un fichier à envoyer.",
  errFileEmpty: "Ce fichier est vide.",
  errFileTooBig: "Ce fichier dépasse 10 Mo. Essayez-en un plus petit.",
  errFileType: "Ce n'est pas un fichier PDF, JPEG, PNG ou HEIC.",
  errExpiryPast: "Cette date est passée. Envoyez-en un encore valide.",
  errDocumentInvalid: "Nous n'avons pas pu accepter ce fichier. Vérifiez-le et réessayez.",
  errDocsQueue:
    "Trop d'essais pour le moment. Attendez une minute et renvoyez-le. Si 20 fichiers attendent déjà une vérification, nous les examinerons d'abord.",
  errDocsOwner: "Seul le propriétaire de l'entreprise peut envoyer des documents.",
  errDocsSend: "Nous n'avons pas pu l'envoyer. Appuyez sur Envoyer pour réessayer.",
  errDownload: "Nous n'avons pas pu obtenir ce fichier. Réessayez.",
  licence_done_body:
    "Nous vérifierons ce que vous avez envoyé et vous dirons s'il manque quelque chose.",
  licence_toast: "Envoyé pour vérification",
  prov_AB: "Alberta",
  prov_BC: "Colombie-Britannique",
  prov_MB: "Manitoba",
  prov_NB: "Nouveau-Brunswick",
  prov_NL: "Terre-Neuve-et-Labrador",
  prov_NS: "Nouvelle-Écosse",
  prov_NT: "Territoires du Nord-Ouest",
  prov_NU: "Nunavut",
  prov_ON: "Ontario",
  prov_PE: "Île-du-Prince-Édouard",
  prov_QC: "Québec",
  prov_SK: "Saskatchewan",
  prov_YT: "Yukon",
};

export const MESSAGES: Readonly<Record<Lang, Messages>> = { en, fr };

/** The support address the copy names. */
export const SUPPORT_EMAIL = "support@heydovo.com";

/** `{name}` placeholders filled in. */
export function fill(text: string, values: Readonly<Record<string, string>>): string {
  return text.replace(/\{(\w+)\}/g, (whole, name: string) => values[name] ?? whole);
}

const ERRORS: Readonly<Record<string, keyof Messages>> = {
  INVALID_CREDENTIALS: "errCredentials",
  CODE_INVALID: "errCode",
  CAPTCHA_FAILED: "errCaptcha",
  RATE_LIMITED: "errRateLimited",
  TWO_FACTOR_REQUIRED: "errNoFactor",
  SESSION_INVALID: "errSessionEnded",
  VALIDATION_FAILED: "errFields",
};

/** What the page says for a refusal code; anything unknown reads as "try again in a minute". */
export function errorText(lang: Lang, code: string): string {
  const key = Object.hasOwn(ERRORS, code) ? ERRORS[code] : undefined;
  return fill(MESSAGES[lang][key ?? "errUnavailable"], { email: SUPPORT_EMAIL });
}

const SIGN_UP_ERRORS: Readonly<Record<string, keyof Messages>> = {
  WEAK_PASSWORD: "errWeakPassword",
  EMAIL_INVALID: "errEmailFormat",
  CODE_INVALID: "errEmailCode",
  CAPTCHA_FAILED: "errCaptchaSignUp",
  RATE_LIMITED: "errRateLimited",
  TOO_MANY_CODES: "errRateLimited",
  PASSWORD_NOT_SET: "errSignUpUnavailable",
};

/**
 * What the sign-up screens say for a refusal. No code names an address that already has an
 * account (the Worker never says so, D-203); anything unknown is "try again in a minute".
 */
export function signUpErrorText(lang: Lang, code: string): string {
  const key = Object.hasOwn(SIGN_UP_ERRORS, code) ? SIGN_UP_ERRORS[code] : undefined;
  return MESSAGES[lang][key ?? "errSignUpUnavailable"];
}

const NOTICES = {
  idle: "noticeIdle",
  ended: "noticeEnded",
  out: "noticeOut",
  codes: "noticeCodes",
  "out-local": "noticeOutLocal",
} as const;

/** Why the sign-in page is showing (`?r=`), or nothing for a reason it does not know. */
export function noticeText(lang: Lang, reason: string | undefined): string | undefined {
  if (reason === undefined || !Object.hasOwn(NOTICES, reason)) return undefined;
  return MESSAGES[lang][NOTICES[reason as keyof typeof NOTICES]];
}

/** The vendor's status in words (no status colours, the direction's L4). */
export function statusText(lang: Lang, status: string): string {
  const key = `status_${status}` as keyof Messages;
  return Object.hasOwn(MESSAGES[lang], key) ? MESSAGES[lang][key] : status;
}

const APPLY_ERRORS: Readonly<Record<string, keyof Messages>> = {
  VALIDATION_FAILED: "errApplyFields",
  CAPTCHA_FAILED: "errApplyCaptcha",
  RATE_LIMITED: "errRateLimited",
  CONFLICT: "errApplyConflict",
};

/** What step 1 says when apply is refused; anything unknown is "try again, nothing was lost". */
export function applyErrorText(lang: Lang, code: string): string {
  const key = Object.hasOwn(APPLY_ERRORS, code) ? APPLY_ERRORS[code] : undefined;
  return fill(MESSAGES[lang][key ?? "errApplyUnavailable"], { email: SUPPORT_EMAIL });
}

/**
 * A failure of apply that counts toward "our side": an answer from us the page cannot name. A call
 * that never arrived (status 0) is as likely the person's own connection, so it never counts.
 */
export function isApplyOutage(answer: { status: number; code: string }): boolean {
  return answer.status !== 0 && !Object.hasOwn(APPLY_ERRORS, answer.code);
}

/**
 * What step 1 says when apply fails (D-206). `failures` is how many times in a row, this one
 * included, it failed in a way the page cannot name. The first reads as a blip; from the second
 * it says plainly the problem is ours and gives support's address with the id the Worker and the
 * gateway logged this try under (`requestId`, given apart as `ref` so the page keeps it on one
 * line; none when the answer never arrived).
 */
export function applyFailure(
  lang: Lang,
  code: string,
  failures: number,
  requestId: string | undefined,
): { title: string; detail?: string; ref?: string } {
  if (Object.hasOwn(APPLY_ERRORS, code) || failures < 2)
    return { title: applyErrorText(lang, code) };
  const t = MESSAGES[lang];
  return requestId === undefined
    ? { title: t.errApplyOutage, detail: fill(t.errApplyOutageHelp, { email: SUPPORT_EMAIL }) }
    : {
        title: t.errApplyOutage,
        detail: fill(t.errApplyOutageRef, { email: SUPPORT_EMAIL }),
        ref: requestId,
      };
}
