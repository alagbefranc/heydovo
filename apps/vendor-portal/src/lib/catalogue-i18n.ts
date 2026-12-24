/**
 * The words of Products, Menu and Services (D-210), English and French, kept with their page as the
 * Orders page's are. French puts U+00A0 before ? ! : ; as i18n.ts does; it is a draft for the
 * native-speaker check (docs/design/VENDOR_PORTAL.md open questions).
 */
import { type Kind, type Naming, type ServiceRow, namingOf } from "./catalogue";
import type { Lang } from "./i18n";
import { money } from "./orders";
import type { Niche } from "./setup";
import type { VendorStatus } from "./vendor";

const NBSP = "\u00a0";

const en = {
  title_product: "Products",
  title_menu: "Menu",
  title_service: "Services",
  lead_product: "What customers can order from you. Dovo only offers what's in stock.",
  lead_menu: "The dishes customers can order. Dovo only offers what's available.",
  lead_service: "What you do and what it costs.",
  add_product: "Add a product",
  add_menu: "Add a dish",
  add_service: "Add a service",
  new_product: "New product",
  new_menu: "New dish",
  new_service: "New service",
  edit_product: "Edit product",
  edit_menu: "Edit dish",
  edit_service: "Edit service",
  name_product: "Product name",
  name_menu: "Dish name",
  name_service: "Service name",
  // The list
  listLabel: "List",
  tabsLabel: "Show",
  tab_all: "All",
  in_product: "In stock",
  in_menu: "Available",
  in_service: "Shown",
  out: "Sold out",
  hidden: "Hidden",
  loading: "Loading",
  more: "Show more",
  colName: "Name",
  colPrice: "Price",
  colState: "Availability",
  colLocation: "Location",
  colMore: "More",
  stockSwitch: "{name} is in stock",
  moreFor: "More for {name}",
  edit: "Edit",
  hide: "Hide from customers",
  show: "Show to customers",
  empty_all_product: "No products yet",
  empty_all_menu: "No dishes yet",
  empty_all_service: "No services yet",
  empty_all_body: "Add your first one. You can fill in the details later.",
  empty_staff_body: "The owner or a manager adds them.",
  empty_in: "Nothing here right now",
  empty_out: "Nothing is sold out",
  empty_hidden: "Nothing is hidden",
  empty_in_body: "What customers can get from you shows here.",
  empty_out_body: "Switch something off when you run out, and it waits here.",
  empty_hidden_body: "What you hide from customers is kept here.",
  failedTitle: "We couldn't load your list",
  failedBody: "Nothing was changed. Try again in a moment.",
  tryAgain: "Try again",
  staffNote: "You can switch items in stock or sold out. The owner or a manager changes the rest.",
  staffNoteService: "The owner or a manager changes these.",
  notOpenTitle: "This page opens once your store is approved",
  notOpenBody: "Until then, your set-up on Home is the place to be.",
  awayTitle: "Your list is put away for now",
  awayBody: "Your store isn't open on Hey Dovo right now. What you listed is kept.",
  soonTitle: "This page opens soon",
  soonBody: "We'll have it here for you before long.",
  // Typed during set-up, kept on this device
  draftTitle: "From your set-up",
  draftBody: "You typed these when you set up your store. Add each one so customers can get it.",
  draftAdd: "Add",
  draftAddName: "Add {name}",
  // The form
  photos: "Photos",
  photosHint: "Up to 10. Customers don't get photos in their texts yet.",
  addPhotos: "Add photos",
  photoNumber: "Photo {n}",
  photoReading: "Getting your photo ready",
  photoSending: "Sending photo {n} of {total}",
  price: "Price",
  priceHour: "Price per hour",
  size: "Size",
  sizeHint: "Like 10 lb or 500 ml.",
  brand: "Brand",
  sale: "Sale price",
  description: "Description",
  descriptionHint: "What it is, in your own words. It helps Dovo find it.",
  moreFields: "Sale price and brand",
  tax: "Tax",
  tax_grocery: "Basic groceries",
  tax_grocery_hint: "Fruit, vegetables, meat, rice, bread. No tax.",
  tax_prepared_food: "Prepared food and snacks",
  tax_prepared_food_hint: "Hot meals, sandwiches, chips, candy, pop. Taxed.",
  tax_general: "Everything else",
  tax_general_hint: "Household goods, beauty, gifts. Taxed.",
  location: "Location",
  state: "Availability",
  hiddenHint: "Customers won't see it. Everything you wrote is kept.",
  pricing: "How you charge",
  pricing_fixed: "Fixed price",
  pricing_hourly: "By the hour",
  pricing_quote: "By quote",
  quoteHint: "No price is shown: you give one for each job.",
  minHours: "Shortest job",
  minHoursNone: "No minimum",
  callout: "Call-out fee",
  calloutHint: "Added to a visit. Leave it empty if you don't charge one.",
  emergency: "Emergency call-out fee",
  emergencyHint: "Used instead of the call-out fee for an urgent visit.",
  hour: "{price} an hour",
  quote: "Quote",
  plusCallout: "{price} + {fee} call-out",
  save: "Save",
  cancel: "Cancel",
  // What happened
  added: "{name} is added.",
  saved: "{name} is saved.",
  nowIn: "{name} is in stock.",
  nowOut: "{name} is sold out. Dovo stops offering it.",
  nowHidden: "{name} is hidden from customers.",
  nowShown: "{name} is shown to customers again.",
  leaveTitle: "Leave without saving?",
  leaveBody: "What you changed here will be lost.",
  leave: "Leave",
  stay: "Keep editing",
  photosLeft: "It's saved, but not every photo went through. {reason}",
  // What is wrong
  errName: "Enter a name.",
  errPrice: "Enter a price like 12.50.",
  errLong: "That's too long. Shorten it a little.",
  errSale: "The sale price must be lower than the price.",
  errTax: "Choose which one it is, so the right tax is charged.",
  err_RESTRICTED_ITEM: "We can't list that kind of item. Nothing was saved.",
  err_NOT_FOUND: "This one isn't in your store any more, or you can't change it at that location.",
  err_location:
    "You can't add items at that location. The owner can tell you which ones are yours.",
  err_FORBIDDEN: "Only the owner or a manager can change this.",
  err_IDEMPOTENCY_KEY_REUSED: "This one looks saved already. Close it and check your list.",
  err_VALIDATION_FAILED: "Something in the form wasn't accepted. Check the prices and try again.",
  err_RATE_LIMITED: "That was a lot at once. Wait a minute, then try again.",
  err_NOT_ELIGIBLE: "We need your licence before you can offer this. Nothing was saved.",
  err_UNAVAILABLE: "We couldn't save that. Nothing was changed. Try again.",
  err_unsure: "We couldn't confirm that it saved. Try again: it won't be added twice.",
  switchUnsure: "We couldn't confirm that. This is your list as it is now.",
  switchUnread: "We couldn't confirm that. Check your connection, then open this page again.",
  moreFailed: "We couldn't load more. Try again.",
  sheetFailed: "We couldn't open this one",
  photo_unreadable: "We couldn't open a picture. Try another one, as a JPEG or PNG.",
  photo_many: "A product can have 10 photos. Remove one to add another.",
  photo_limited: "That was a lot of photos at once. Wait a minute, then press Save for the rest.",
  photo_failed: "We couldn't send it. Press Save to try again.",
};

export type CatalogueText = typeof en;

const fr: CatalogueText = {
  title_product: "Produits",
  title_menu: "Menu",
  title_service: "Services",
  lead_product:
    "Ce que les clients peuvent vous commander. Dovo ne propose que ce qui est en stock.",
  lead_menu:
    "Les plats que les clients peuvent commander. Dovo ne propose que ce qui est disponible.",
  lead_service: "Ce que vous faites et combien cela coûte.",
  add_product: "Ajouter un produit",
  add_menu: "Ajouter un plat",
  add_service: "Ajouter un service",
  new_product: "Nouveau produit",
  new_menu: "Nouveau plat",
  new_service: "Nouveau service",
  edit_product: "Modifier le produit",
  edit_menu: "Modifier le plat",
  edit_service: "Modifier le service",
  name_product: "Nom du produit",
  name_menu: "Nom du plat",
  name_service: "Nom du service",
  listLabel: "Liste",
  tabsLabel: "Afficher",
  tab_all: "Tout",
  in_product: "En stock",
  in_menu: "Disponible",
  in_service: "Affiché",
  out: "Épuisé",
  hidden: "Masqué",
  loading: "Chargement",
  more: "Afficher plus",
  colName: "Nom",
  colPrice: "Prix",
  colState: "Disponibilité",
  colLocation: "Adresse",
  colMore: "Plus",
  stockSwitch: "{name} est en stock",
  moreFor: "Plus pour {name}",
  edit: "Modifier",
  hide: "Masquer aux clients",
  show: "Afficher aux clients",
  empty_all_product: "Aucun produit pour l'instant",
  empty_all_menu: "Aucun plat pour l'instant",
  empty_all_service: "Aucun service pour l'instant",
  empty_all_body: "Ajoutez le premier. Vous pourrez compléter les détails plus tard.",
  empty_staff_body: "Le propriétaire ou un gérant les ajoute.",
  empty_in: "Rien ici pour l'instant",
  empty_out: "Rien n'est épuisé",
  empty_hidden: "Rien n'est masqué",
  empty_in_body: "Ce que les clients peuvent obtenir de vous s'affiche ici.",
  empty_out_body: "Désactivez un article quand vous n'en avez plus, et il attend ici.",
  empty_hidden_body: "Ce que vous masquez aux clients est gardé ici.",
  failedTitle: "Nous n'avons pas pu charger votre liste",
  failedBody: "Rien n'a changé. Réessayez dans un instant.",
  tryAgain: "Réessayer",
  staffNote:
    "Vous pouvez indiquer ce qui est en stock ou épuisé. Le propriétaire ou un gérant change le reste.",
  staffNoteService: "Le propriétaire ou un gérant les change.",
  notOpenTitle: "Cette page ouvre une fois votre commerce approuvé",
  notOpenBody: "D'ici là, tout se passe dans votre configuration, à l'accueil.",
  awayTitle: "Votre liste est rangée pour l'instant",
  awayBody:
    "Votre commerce n'est pas ouvert sur Hey Dovo en ce moment. Ce que vous avez ajouté est gardé.",
  soonTitle: "Cette page ouvre bientôt",
  soonBody: "Vous la trouverez ici sous peu.",
  draftTitle: "De votre configuration",
  draftBody:
    "Vous les avez entrés en configurant votre commerce. Ajoutez chacun pour que les clients puissent l'obtenir.",
  draftAdd: "Ajouter",
  draftAddName: "Ajouter {name}",
  photos: "Photos",
  photosHint: "Jusqu'à 10. Les clients ne reçoivent pas encore de photos dans leurs textos.",
  addPhotos: "Ajouter des photos",
  photoNumber: "Photo {n}",
  photoReading: "Préparation de votre photo",
  photoSending: "Envoi de la photo {n} sur {total}",
  price: "Prix",
  priceHour: "Prix de l'heure",
  size: "Format",
  sizeHint: "Comme 10 lb ou 500 ml.",
  brand: "Marque",
  sale: "Prix réduit",
  description: "Description",
  descriptionHint: "Ce que c'est, dans vos mots. Cela aide Dovo à le trouver.",
  moreFields: "Prix réduit et marque",
  tax: "Taxe",
  tax_grocery: "Produits d'épicerie de base",
  tax_grocery_hint: "Fruits, légumes, viande, riz, pain. Sans taxe.",
  tax_prepared_food: "Plats préparés et collations",
  tax_prepared_food_hint:
    "Repas chauds, sandwichs, croustilles, bonbons, boissons gazeuses. Taxés.",
  tax_general: "Tout le reste",
  tax_general_hint: "Articles ménagers, beauté, cadeaux. Taxés.",
  location: "Adresse",
  state: "Disponibilité",
  hiddenHint: "Les clients ne le verront pas. Tout ce que vous avez écrit est gardé.",
  pricing: "Votre façon de facturer",
  pricing_fixed: "Prix fixe",
  pricing_hourly: "À l'heure",
  pricing_quote: "Sur devis",
  quoteHint: `Aucun prix n'est affiché${NBSP}: vous en donnez un pour chaque travail.`,
  minHours: "Durée minimale",
  minHoursNone: "Aucun minimum",
  callout: "Frais de déplacement",
  calloutHint: "Ajoutés à une visite. Laissez vide si vous n'en facturez pas.",
  emergency: "Frais de déplacement d'urgence",
  emergencyHint: "Remplacent les frais de déplacement pour une visite urgente.",
  hour: "{price} l'heure",
  quote: "Sur devis",
  plusCallout: "{price} + {fee} de déplacement",
  save: "Enregistrer",
  cancel: "Annuler",
  added: `Ajouté${NBSP}: {name}.`,
  saved: `Enregistré${NBSP}: {name}.`,
  nowIn: `En stock${NBSP}: {name}.`,
  nowOut: `Épuisé${NBSP}: {name}. Dovo ne le propose plus.`,
  nowHidden: `Masqué aux clients${NBSP}: {name}.`,
  nowShown: `Affiché de nouveau aux clients${NBSP}: {name}.`,
  leaveTitle: `Quitter sans enregistrer${NBSP}?`,
  leaveBody: "Ce que vous avez changé ici sera perdu.",
  leave: "Quitter",
  stay: "Continuer",
  photosLeft: "C'est enregistré, mais toutes les photos ne sont pas passées. {reason}",
  errName: "Entrez un nom.",
  errPrice: "Entrez un prix comme 12,50.",
  errLong: "C'est trop long. Raccourcissez un peu.",
  errSale: "Le prix réduit doit être plus bas que le prix.",
  errTax: "Choisissez ce que c'est, pour que la bonne taxe soit facturée.",
  err_RESTRICTED_ITEM: "Nous ne pouvons pas afficher ce type d'article. Rien n'a été enregistré.",
  err_NOT_FOUND:
    "Il n'est plus dans votre commerce, ou vous ne pouvez pas le changer à cette adresse.",
  err_location:
    "Vous ne pouvez rien ajouter à cette adresse. Le propriétaire peut vous dire lesquelles sont les vôtres.",
  err_FORBIDDEN: "Seul le propriétaire ou un gérant peut changer ceci.",
  err_IDEMPOTENCY_KEY_REUSED:
    "Il semble déjà enregistré. Fermez cette fenêtre et vérifiez votre liste.",
  err_VALIDATION_FAILED:
    "Quelque chose dans le formulaire n'a pas été accepté. Vérifiez les prix et réessayez.",
  err_RATE_LIMITED: "Cela fait beaucoup d'un coup. Attendez une minute, puis réessayez.",
  err_NOT_ELIGIBLE:
    "Il nous faut votre permis avant que vous puissiez offrir ceci. Rien n'a été enregistré.",
  err_UNAVAILABLE: "Nous n'avons pas pu enregistrer. Rien n'a changé. Réessayez.",
  err_unsure: `Nous n'avons pas pu confirmer l'enregistrement. Réessayez${NBSP}: il ne sera pas ajouté deux fois.`,
  switchUnsure: "Nous n'avons pas pu le confirmer. Voici votre liste comme elle est maintenant.",
  switchUnread:
    "Nous n'avons pas pu le confirmer. Vérifiez votre connexion, puis ouvrez cette page de nouveau.",
  moreFailed: "Nous n'avons pas pu charger la suite. Réessayez.",
  sheetFailed: "Nous n'avons pas pu l'ouvrir",
  photo_unreadable:
    "Nous n'avons pas pu ouvrir une image. Essayez-en une autre, en JPEG ou en PNG.",
  photo_many: "Un produit peut avoir 10 photos. Retirez-en une pour en ajouter une autre.",
  photo_limited:
    "Cela fait beaucoup de photos d'un coup. Attendez une minute, puis appuyez sur Enregistrer pour les autres.",
  photo_failed: "Nous n'avons pas pu l'envoyer. Appuyez sur Enregistrer pour réessayer.",
};

export const CATALOGUE_TEXT: Readonly<Record<Lang, CatalogueText>> = { en, fr };

/** What the page calls itself and what it lists: products, a menu's dishes, or services. */
export function catalogueWords(
  lang: Lang,
  kind: Kind,
  niche: Niche | undefined,
): Record<"title" | "lead" | "add" | "fresh" | "edit" | "name" | "in" | "empty", string> {
  const t = CATALOGUE_TEXT[lang];
  const naming: Naming = namingOf(kind, niche);
  return {
    title: t[`title_${naming}`],
    lead: t[`lead_${naming}`],
    add: t[`add_${naming}`],
    fresh: t[`new_${naming}`],
    edit: t[`edit_${naming}`],
    name: t[`name_${naming}`],
    in: t[`in_${naming}`],
    empty: t[`empty_all_${naming}`],
  };
}

/** Why the page is not open: not approved yet, paused or closed, or not switched on here. */
export function closedText(
  lang: Lang,
  status: VendorStatus | undefined,
): { title: string; body: string } {
  const t = CATALOGUE_TEXT[lang];
  if (status === "approved") return { title: t.soonTitle, body: t.soonBody };
  return status === "paused" || status === "closed"
    ? { title: t.awayTitle, body: t.awayBody }
    : { title: t.notOpenTitle, body: t.notOpenBody };
}

const CODES = [
  "RESTRICTED_ITEM",
  "NOT_FOUND",
  "FORBIDDEN",
  "VALIDATION_FAILED",
  "RATE_LIMITED",
  "NOT_ELIGIBLE",
  "IDEMPOTENCY_KEY_REUSED",
] as const;

/** What the page says when a save is refused; anything unknown is "nothing was changed". */
export function catalogueErrorText(lang: Lang, code: string): string {
  const t = CATALOGUE_TEXT[lang];
  const known = CODES.find((c) => c === code);
  return known === undefined ? t.err_UNAVAILABLE : t[`err_${known}`];
}

export function photoErrorText(lang: Lang, code: string): string {
  const t = CATALOGUE_TEXT[lang];
  if (code === "VALIDATION_FAILED") return t.photo_unreadable;
  if (code === "CONFLICT") return t.photo_many;
  if (code === "RATE_LIMITED") return t.photo_limited;
  return t.photo_failed;
}

/** "$60.00", "$120.00 an hour + $89.00 call-out", "Quote". */
export function servicePrice(
  lang: Lang,
  row: Pick<ServiceRow, "pricingType" | "priceCents" | "hourlyRateCents" | "calloutFeeCents">,
): string {
  const t = CATALOGUE_TEXT[lang];
  const price =
    row.pricingType === "quote"
      ? t.quote
      : row.pricingType === "hourly"
        ? t.hour.replace("{price}", () => money(row.hourlyRateCents ?? 0, lang))
        : money(row.priceCents ?? 0, lang);
  if (row.calloutFeeCents === 0) return price;
  return t.plusCallout
    .replace("{price}", () => price)
    .replace("{fee}", () => money(row.calloutFeeCents, lang));
}
