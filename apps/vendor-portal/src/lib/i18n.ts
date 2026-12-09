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

  // Refusals
  errCredentials: "That email and password don't match. Check both and try again.",
  errCode: "That code didn't work. Codes change every 30 seconds, so enter the newest one.",
  errCodeFormat: "Enter the 6 digits from your authenticator app.",
  errFields: "Enter your email and password.",
  errEmail: "Enter your email address.",
  errEmailFormat: "That doesn't look like an email address. Check it and try again.",
  errPassword: "Enter your password.",
  errCaptcha: "We couldn't confirm this sign-in came from a person. Try again.",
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
  storeLabel: "Store",
  status_applied: "Application received",
  status_under_review: "Under review",
  status_approved: "Live",
  status_paused: "Paused by Hey Dovo",
  status_rejected: "Not approved",
  status_closed: "Closed",
  locationPaused: "New orders paused",
  queueTitle: "Orders",
  queueEmptyTitle: "Your orders will show here soon",
  queueEmptyBody:
    "Until then, keep running them by text: Dovo texts each new order to your phone, and you answer there.",
  reviewBody: "We're checking your documents. This usually takes 1 to 2 business days.",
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
  navGetStarted: "Get started",
  navHome: "Home",
  navMore: "More",
  navMenu: "Menu",
  help: "Help",
  accountNew: "Your new business",
  pillOpen: "Open",
  pillPaused: "Paused",
  pillNotOpen: "Not open yet",

  // Home before approval: Get started (D-180)
  homeWelcome: "Welcome",
  homeWelcomeName: "Welcome, {name}",
  getStartedTitle: "Let's get you set up",
  getStartedLede: "You're {n} steps away from opening",
  getStartedLedeOne: "You're 1 step away from opening",
  getStartedLedeNone: "You're all set. We'll take it from here.",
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
  nextStep: "Next step",
  alt_store_business:
    "Illustration of two grocers setting out fresh vegetables in front of their shop",
  alt_store_where: "Illustration of a grocer handing a customer a full paper bag",
  alt_store_catalogue: "Illustration of a shopkeeper stocking shelves of jars and rice",
  alt_store_paid: "Illustration of a grocer reading receipts at the counter",
  alt_food_business:
    "Illustration of a restaurant owner in an apron at the door of his dining room",
  alt_food_where: "Illustration of a cook handing a takeout bag to a courier",
  alt_food_catalogue: "Illustration of a table of pho, spring rolls and herbs",
  alt_food_paid: "Illustration of a cook checking orders on a tablet",
  alt_onsite_business: "Illustration of a tradesperson beside her work van in front of a house",
  alt_onsite_where: "Illustration of a tradesperson ringing a customer's doorbell",
  alt_onsite_catalogue: "Illustration of an electrician fitting a ceiling light",
  alt_onsite_paid: "Illustration of a plumber talking with a customer beside the open sink cabinet",
  alt_appointments_business: "Illustration of a calm salon with two chairs and mirrors",
  alt_appointments_where:
    "Illustration of a salon owner at the front desk with the appointment book",
  alt_appointments_catalogue: "Illustration of a nail technician giving a manicure",
  alt_appointments_paid:
    "Illustration of a barber finishing a cut while the client smiles in the mirror",
  alt_appointments_licence: "Illustration of a framed licence on the wall",
  alt_hero_grocer: "Illustration of a grocer in his shop, shelves of produce behind him",
  alt_hero_specialty: "Illustration of a shopkeeper behind a counter of hot sauces and spices",
  alt_hero_food: "Illustration of a cook plating food in a restaurant kitchen",
  alt_hero_home: "Illustration of a tradesperson with her tool bag in a client's kitchen",
  alt_hero_vehicle: "Illustration of a mechanic wiping his hands beside an open car hood",
  alt_hero_beauty: "Illustration of a nail technician at her table in a salon",
  alt_hero_health: "Illustration of a practitioner taking notes with a client",
  navCatalogue: "Catalogue",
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
  step_licence_body: "Your professional licence or registration, checked before you open.",
  bookingsSoonTitle: "Bookings open soon",
  bookingsSoonBody: "Set up your business now. We'll tell you when customers can book you.",
  accountMenu: "Account",
  step_payouts: "Getting paid",
  step_payouts_body: "Where we send your money. We use Stripe.",
  start: "Start",
  allSet: "All set",
  soon: "Coming soon",
  appTitle: "Your application",
  app_none: "Not sent yet",
  app_none_body:
    "Finish \u201cYour business\u201d to apply. We check every business before it opens.",
  app_review: "Under review",
  app_rejected: "Not approved",

  // Wizard step 1: your business (9970's full-screen pattern)
  wizLabel: "Set up your business",
  wizTitle: "Tell us about your business",
  wizWhereTitle: "Where are you?",
  wizProgress: "Step {n} of {total}",
  close: "Close setup",
  groupLabel: "What do you do?",
  group_grocer: "Grocer",
  group_specialty: "Specialty store",
  group_restaurant: "Restaurant or cloud kitchen",
  group_home: "Home services",
  group_beauty: "Beauty and personal care",
  group_wellness: "Health and wellness",
  group_vehicle: "Vehicle services",
  group_other: "Other",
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
  line1Label: "Street address",
  line2Label: "Unit or suite",
  cityLabel: "City",
  provinceLabel: "Province or territory",
  postalCodeLabel: "Postal code",
  back: "Back",
  skip: "Skip this step",
  next: "Next",
  errRequired: "Fill this in.",
  errGroup: "Choose what you do.",
  errProvince: "Choose your province or territory.",
  errPostalCode: "Enter a postal code like R3C 1A1.",
  errApplyFields: "Something in the form didn't go through. Check each field and try again.",
  errApplyCaptcha: "We couldn't confirm this came from a person. Try again.",
  errApplyConflict:
    "This sign-in already belongs to another store. Apply with a different email, or write to {email}.",
  errApplyUnavailable: "We couldn't send this right now. Nothing was lost: try again in a minute.",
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
  upToKm: "Up to {n} km",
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
  midnight: "Midnight",
  errNoDays: "Choose at least one day.",
  errHoursOrder: "Close after you open.",
  itemName_product: "Product name",
  itemName_dish: "Dish name",
  itemName_service: "Service name",
  priceLabel: "Price",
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

  errCredentials:
    "Ce courriel et ce mot de passe ne correspondent pas. Vérifiez les deux et réessayez.",
  errCode: `Ce code n'a pas fonctionné. Les codes changent toutes les 30 secondes${NBSP}: entrez le plus récent.`,
  errCodeFormat: "Entrez les 6 chiffres de votre application d'authentification.",
  errFields: "Entrez votre courriel et votre mot de passe.",
  errEmail: "Entrez votre adresse courriel.",
  errEmailFormat: "Cette adresse courriel semble incomplète. Vérifiez-la et réessayez.",
  errPassword: "Entrez votre mot de passe.",
  errCaptcha: "Nous n'avons pas pu confirmer que cette connexion vient d'une personne. Réessayez.",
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
  storeLabel: "Commerce",
  status_applied: "Demande reçue",
  status_under_review: "En cours d'examen",
  status_approved: "En ligne",
  status_paused: "En pause par Hey Dovo",
  status_rejected: "Non approuvé",
  status_closed: "Fermé",
  locationPaused: "Nouvelles commandes en pause",
  queueTitle: "Commandes",
  queueEmptyTitle: "Vos commandes s'afficheront ici bientôt",
  queueEmptyBody: `D'ici là, continuez par texto${NBSP}: Dovo texte chaque nouvelle commande à votre téléphone, et vous répondez là.`,
  reviewBody: "Nous vérifions vos documents. Cela prend généralement 1 à 2 jours ouvrables.",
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

  navGetStarted: "Pour commencer",
  navHome: "Accueil",
  navMore: "Plus",
  navMenu: "Menu",
  help: "Aide",
  accountNew: "Votre nouvelle entreprise",
  pillOpen: "Ouvert",
  pillPaused: "En pause",
  pillNotOpen: "Pas encore ouvert",

  homeWelcome: "Bienvenue",
  homeWelcomeName: "Bienvenue, {name}",
  getStartedTitle: "Préparons votre commerce",
  getStartedLede: "Plus que {n} étapes avant d'ouvrir",
  getStartedLedeOne: "Plus qu'une étape avant d'ouvrir",
  getStartedLedeNone: "Tout est prêt. Nous nous occupons du reste.",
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
  cta_payouts: "Configurer les versements",
  nextStep: "Prochaine étape",
  alt_store_business:
    "Illustration de deux épiciers qui installent des légumes frais devant leur boutique",
  alt_store_where: "Illustration d'une épicière qui tend un sac de papier plein à une cliente",
  alt_store_catalogue: "Illustration d'un commerçant qui garnit des étagères de bocaux et de riz",
  alt_store_paid: "Illustration d'une épicière qui lit des reçus au comptoir",
  alt_food_business: "Illustration d'un restaurateur en tablier à la porte de sa salle à manger",
  alt_food_where: "Illustration d'une cuisinière qui tend un sac à emporter à un livreur",
  alt_food_catalogue: "Illustration d'une table avec une soupe pho, des rouleaux et des herbes",
  alt_food_paid: "Illustration d'une cuisinière qui vérifie les commandes sur une tablette",
  alt_onsite_business: "Illustration d'une artisane à côté de sa camionnette devant une maison",
  alt_onsite_where: "Illustration d'un artisan qui sonne à la porte d'un client",
  alt_onsite_catalogue: "Illustration d'une électricienne qui installe un plafonnier",
  alt_onsite_paid: "Illustration d'un plombier qui parle avec une cliente près de l'évier ouvert",
  alt_appointments_business: "Illustration d'un salon calme avec deux fauteuils et des miroirs",
  alt_appointments_where:
    "Illustration d'une propriétaire de salon à l'accueil avec le carnet de rendez-vous",
  alt_appointments_catalogue:
    "Illustration d'une technicienne en pose d'ongles qui fait une manucure",
  alt_appointments_paid:
    "Illustration d'un barbier qui termine une coupe, le client sourit dans le miroir",
  alt_appointments_licence: "Illustration d'un permis encadré au mur",
  alt_hero_grocer:
    "Illustration d'un épicier dans sa boutique, des étagères de produits derrière lui",
  alt_hero_specialty:
    "Illustration d'une commerçante derrière un comptoir de sauces piquantes et d'épices",
  alt_hero_food:
    "Illustration d'un cuisinier qui dresse une assiette dans la cuisine d'un restaurant",
  alt_hero_home: "Illustration d'une artisane avec son sac à outils dans la cuisine d'un client",
  alt_hero_vehicle: "Illustration d'un mécanicien qui s'essuie les mains près d'un capot ouvert",
  alt_hero_beauty: "Illustration d'une technicienne en pose d'ongles à sa table dans un salon",
  alt_hero_health: "Illustration d'une praticienne qui prend des notes avec une cliente",
  navCatalogue: "Catalogue",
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
    "Votre permis ou votre inscription à l'ordre professionnel, vérifié avant l'ouverture.",
  bookingsSoonTitle: "Les réservations ouvrent bientôt",
  accountMenu: "Compte",
  bookingsSoonBody:
    "Préparez votre entreprise dès maintenant. Nous vous dirons quand les clients pourront réserver.",
  step_payouts: "Être payé",
  step_payouts_body: "Où nous versons votre argent. Nous utilisons Stripe.",
  start: "Commencer",
  allSet: "Terminé",
  soon: "Bientôt offert",
  appTitle: "Votre demande",
  app_none: "Pas encore envoyée",
  app_none_body: `Terminez «${NBSP}Votre entreprise${NBSP}» pour faire votre demande. Nous vérifions chaque entreprise avant son ouverture.`,
  app_review: "En cours d'examen",
  app_rejected: "Non approuvée",

  wizLabel: "Préparer votre entreprise",
  wizTitle: "Parlez-nous de votre entreprise",
  wizWhereTitle: "Où êtes-vous\u00a0?",
  wizProgress: "Étape {n} sur {total}",
  close: "Fermer la configuration",
  groupLabel: `Que faites-vous${NBSP}?`,
  group_grocer: "Épicerie",
  group_specialty: "Commerce spécialisé",
  group_restaurant: "Restaurant ou cuisine virtuelle",
  group_home: "Services à domicile",
  group_beauty: "Beauté et soins personnels",
  group_wellness: "Santé et bien-être",
  group_vehicle: "Services automobiles",
  group_other: "Autre",
  hint_home: "Plomberie, électricité, toiture, ménage et plus.",
  hint_beauty: "Salons, barbiers, ongles, spas.",
  hint_wellness: "Cliniques esthétiques, massothérapie.",
  hint_vehicle: "Mécanique, pneus, esthétique automobile.",
  displayNameLabel: "Nom de l'entreprise",
  displayNameHint: "Le nom que voient les clients.",
  legalNameLabel: "Nom légal",
  legalNameHint: "Tel qu'enregistré. Ensuite, il change seulement après notre examen.",
  businessNumberLabel: "Numéro d'entreprise",
  line1Label: "Adresse",
  line2Label: "Appartement ou bureau",
  cityLabel: "Ville",
  provinceLabel: "Province ou territoire",
  postalCodeLabel: "Code postal",
  back: "Retour",
  skip: "Passer cette étape",
  next: "Suivant",
  errRequired: "Remplissez ce champ.",
  errGroup: "Choisissez ce que vous faites.",
  errProvince: "Choisissez votre province ou territoire.",
  errPostalCode: "Entrez un code postal comme R3C 1A1.",
  errApplyFields: "Une partie du formulaire n'est pas passée. Vérifiez chaque champ et réessayez.",
  errApplyCaptcha:
    "Nous n'avons pas pu confirmer que cette demande vient d'une personne. Réessayez.",
  errApplyConflict:
    "Cette connexion appartient déjà à un autre commerce. Faites votre demande avec un autre courriel, ou écrivez à {email}.",
  errApplyUnavailable: `Nous n'avons pas pu l'envoyer pour le moment. Rien n'est perdu${NBSP}: réessayez dans une minute.`,
  toastSaved: "Renseignements de l'entreprise enregistrés",
  doneTitle: "C'est fait",
  doneBody: "Nous examinons votre entreprise. Vous pourrez ouvrir une fois approuvée.",
  doneButton: "Retour à Pour commencer",

  // Pour commencer, étapes 2 à 4 (D-189)
  waysTitle_order: `Comment les clients reçoivent-ils leur commande${NBSP}?`,
  waysTitle_work: `Où faites-vous le travail${NBSP}?`,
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
  upToKm: "Jusqu'à {n} km",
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
  midnight: "Minuit",
  errNoDays: "Choisissez au moins un jour.",
  errHoursOrder: "Fermez après l'ouverture.",
  itemName_product: "Nom du produit",
  itemName_dish: "Nom du plat",
  itemName_service: "Nom du service",
  priceLabel: "Prix",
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
