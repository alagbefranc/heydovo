/**
 * The words of "Add many at once", English and French, kept with their page as the list's are
 * (catalogue-i18n.ts, whose tax, price and size words it uses). French puts U+00A0 before ? ! : ;
 * and is a draft for the native-speaker check (docs/design/VENDOR_PORTAL.md open questions).
 */
import type { Lang } from "./i18n";
import { fill } from "./i18n";
import { type Problem, short } from "./import-items";
import { money } from "./orders";

const NBSP = "\u00a0";

const en = {
  title: "Add many at once",
  lead: "Bring in the list from your till or your spreadsheet.",
  step: "Step {n} of 3",
  staffTitle: "The owner or a manager adds items",
  staffBody: "You can still switch items in stock and sold out on the list.",
  toList: "Back to the list",
  // 1. The file
  fileTitle: "Choose your file",
  fileLabel: "Your list, as an Excel or CSV file",
  fileHint: "It needs a name and a price for each item. Up to 2,000 items.",
  filePick: "Choose an Excel or CSV file",
  fileOther: "Using Google Sheets or Numbers? Save your list as Excel or CSV first.",
  fileReading: "Reading your file",
  file_empty: "There are no items in that file.",
  file_excel:
    "That Excel file is an older kind, or it's locked with a password. Save it as an Excel Workbook (.xlsx) without a password, then choose it again.",
  file_notCsv:
    "We can't read that kind of file. Save your list as Excel or CSV, then choose it here.",
  file_tooBig: "That file is over 3 MB. Split it, then add the parts one after the other.",
  file_heavy:
    "That file holds more than we can read here. Copy just your items into a new file, then choose that one.",
  file_quote:
    "In row {row}, a quote mark opens and never closes. Fix it in your file, then choose it again.",
  file_tooManyRows:
    "That list has more than 2,000 items. Split it, then add the parts one after the other.",
  file_tooManyColumns:
    "That list has more than 100 columns. Keep the ones you need, then choose it again.",
  file_unread: "We couldn't open that file. Try again.",
  // 2. The columns
  matchTitle: "What is in each column?",
  matchOne: "We found 1 item. Check what we matched, and change what isn't right.",
  matchMany: "We found {n} items. Check what we matched, and change what isn't right.",
  sheetLabel: "Which sheet is your list on?",
  matchLabel: "Your columns",
  column: "Column {n}",
  columnIs: "What {column} is",
  blank: "empty",
  field_none: "Don't use",
  field_name: "Name",
  field_price: "Price",
  field_size: "Size",
  field_description: "Description",
  field_brand: "Brand",
  unusedOne: "1 column we won't use",
  unusedMany: "{n} columns we won't use",
  needName: "Choose which column is the name.",
  needPrice: "Choose which column is the price.",
  firstItem: "Row {n} is an item, not the names of the columns",
  centsTitle: "Are these prices in dollars or in cents?",
  centsHint: "They have no decimals, and they look high for your store.",
  dollars: "Dollars",
  cents: "Cents",
  centsSample: "{said} is {price}",
  needCents: "Choose dollars or cents.",
  moved: "{column} is no longer used for this: each one comes from a single column.",
  allTitle: "The same for all of them",
  taxLabel: "Which kind of items are they?",
  taxHint: "This sets the tax. You can change it for one item in the next step.",
  toCheck: "Check the items",
  comparing: "Comparing with your list",
  compareFailed: "We couldn't read your list to compare. Try again.",
  back: "Back",
  // 3. The check
  checkTitle: "Check your items",
  checkBody: "Nothing is saved until you publish, and then only what's ready.",
  needsTitle: "Needs you",
  needsBody: "Settle these or leave them out. The others don't have to wait for them.",
  needsDone: "All settled.",
  readyTitle: "Ready",
  readyNone: "Nothing is ready yet.",
  readyBadge: "Ready",
  outBadge: "Left out",
  leaveOut: "Leave out",
  leaveOutName: "Leave out {name}",
  leaveAll: "Leave all of these out",
  putBack: "Put back",
  putBackName: "Put back {name}",
  itsNew: "It's another one",
  itsSame: "It's the same one",
  editName: "Edit {name}",
  done: "Done",
  row: "Row {n}",
  p_name: "It has no name.",
  p_nameLong: "The name is too long. 120 characters at most.",
  p_price: "We can't tell the price from “{said}”.",
  p_priceNone: "It has no price.",
  p_size: "The size is too long. 40 characters at most.",
  p_brand: "The brand is too long. 80 characters at most.",
  p_description: "The description is too long. 1,000 characters at most.",
  p_tax: "Choose what kind of item it is, so the right tax is charged.",
  p_many: "Your list has this one more than once, at different prices. Change it there.",
  p_twice:
    "Your file has it again, at {price}. Leave one of them out, or give each its own size or brand.",
  p_sale:
    "It's on sale at {price}. The new price has to be higher, or end the sale on your list first.",
  p_alike: "You already sell {name}, size {size}. Is this another one?",
  p_alikeNone: "You already sell {name}, with no size. Is this another one?",
  p_which:
    "Your list has {name} at {price}, and your file has it in more than one brand. Is this the one on your list?",
  p_whichBrand: "Your list has this one from {brand}, at {price}. Is it the same one?",
  p_refused: "We couldn't take this one as it is. Change it, or leave it out.",
  newPrice: "New price",
  sameTitle: "Already on your list",
  sameBody: "Same price as now, so nothing changes.",
  twiceNote: "Twice in your file",
  outTitle: "Left out",
  hiddenTitle: "Hidden on your list",
  hiddenBody: "They stay hidden unless you show them again. A new price is saved either way.",
  showAgain: "Show again",
  showAgainName: "Show again: {name}",
  showAll: "Show all of these again",
  shownBadge: "Shown again",
  cleanedTitle: "Without their sign",
  cleanedWas: "In your file: “{was}”",
  cleanedOne:
    "1 item started with a sign like = or +. We took the sign off, so a spreadsheet never runs it as a formula.",
  cleanedMany:
    "{n} items started with a sign like = or +. We took the sign off, so a spreadsheet never runs them as a formula.",
  publishOne: "Publish {n} item",
  publishMany: "Publish {n} items",
  allSame: "Everything in this file is already on your list.",
  toColumns: "Change the columns",
  otherFile: "Choose another file",
  // Saving
  savingTitle: "Saving your items",
  savingCount: "{n} of {total} saved",
  savingBody: "Keep this page open.",
  savingSlow: "Keep this page open. New prices go a few at a time, so this many take some minutes.",
  pausedTitle: "{n} of {total} are saved",
  pausedUnsure:
    "We couldn't confirm the last ones. Carry on: what's on your list by now isn't added again.",
  pausedAway:
    "You left before the rest were saved. Carry on: what's on your list by now isn't added again.",
  pausedBusy: "Another tab is saving a list for this store. Let it finish, then carry on here.",
  pausedFull:
    "This browser has no room to keep your list while it saves, so we stopped before sending more. Split your file, or use another browser. What's on your list by now isn't added again.",
  carryOn: "Carry on",
  savedTitle: "Saved",
  unsureTitle: "Not confirmed yet",
  unsavedTitle: "Not saved yet",
  // The end
  doneOne: "1 item is saved",
  doneMany: "{n} items are saved",
  doneNone: "Nothing new was saved",
  doneBody: "Add photos from your list when you're ready.",
  doneAdded: "Added",
  doneUpdated: "New prices",
  doneShown: "Shown again",
  doneSame: "Already on your list",
  doneOut: "Left out",
  leftOne: "1 item still needs you",
  leftMany: "{n} items still need you",
  leftGo: "Look at them",
  seeList: "See your list",
  another: "Add another file",
};

export type ImportText = typeof en;

const fr: ImportText = {
  title: "Ajouter plusieurs à la fois",
  lead: "Apportez la liste de votre caisse ou de votre tableur.",
  step: "Étape {n} sur 3",
  staffTitle: "La direction du commerce ajoute les articles",
  staffBody: "Vous pouvez toujours indiquer ce qui est en stock ou épuisé dans la liste.",
  toList: "Retour à la liste",
  fileTitle: "Choisissez votre fichier",
  fileLabel: "Votre liste, en fichier Excel ou CSV",
  fileHint: `Il faut un nom et un prix pour chaque article. Jusqu'à 2${NBSP}000 articles.`,
  filePick: "Choisir un fichier Excel ou CSV",
  fileOther: `Avec Google Sheets ou Numbers${NBSP}: enregistrez d'abord votre liste en Excel ou en CSV.`,
  fileReading: "Lecture de votre fichier",
  file_empty: "Il n'y a aucun article dans ce fichier.",
  file_excel:
    "Ce fichier Excel est d'un ancien format ou protégé par un mot de passe. Enregistrez-le en classeur Excel (.xlsx) sans mot de passe, puis choisissez-le de nouveau.",
  file_notCsv:
    "Nous ne pouvons pas lire ce type de fichier. Enregistrez votre liste en Excel ou en CSV, puis choisissez-la ici.",
  file_tooBig: "Ce fichier dépasse 3 Mo. Divisez-le, puis ajoutez les parties l'une après l'autre.",
  file_heavy:
    "Ce fichier contient plus que ce que nous pouvons lire ici. Copiez seulement vos articles dans un nouveau fichier, puis choisissez celui-là.",
  file_quote:
    "À la ligne {row}, un guillemet s'ouvre et ne se ferme jamais. Corrigez-le dans votre fichier, puis choisissez-le de nouveau.",
  file_tooManyRows: `Cette liste a plus de 2${NBSP}000 articles. Divisez-la, puis ajoutez les parties l'une après l'autre.`,
  file_tooManyColumns:
    "Cette liste a plus de 100 colonnes. Gardez celles qu'il vous faut, puis choisissez-la de nouveau.",
  file_unread: "Nous n'avons pas pu ouvrir ce fichier. Réessayez.",
  matchTitle: `Que contient chaque colonne${NBSP}?`,
  matchOne:
    "Nous avons trouvé 1 article. Vérifiez ce que nous avons associé et changez ce qui n'est pas juste.",
  matchMany:
    "Nous avons trouvé {n} articles. Vérifiez ce que nous avons associé et changez ce qui n'est pas juste.",
  sheetLabel: `Sur quelle feuille est votre liste${NBSP}?`,
  matchLabel: "Vos colonnes",
  column: "Colonne {n}",
  columnIs: "Ce que contient {column}",
  blank: "vide",
  field_none: "Ne pas utiliser",
  field_name: "Nom",
  field_price: "Prix",
  field_size: "Format",
  field_description: "Description",
  field_brand: "Marque",
  unusedOne: "1 colonne que nous n'utiliserons pas",
  unusedMany: "{n} colonnes que nous n'utiliserons pas",
  needName: "Choisissez la colonne du nom.",
  needPrice: "Choisissez la colonne du prix.",
  firstItem: "La ligne {n} est un article, pas les noms des colonnes",
  centsTitle: `Ces prix sont-ils en dollars ou en cents${NBSP}?`,
  centsHint: "Ils n'ont pas de décimales et semblent élevés pour votre commerce.",
  dollars: "Dollars",
  cents: "Cents",
  centsSample: "{said} vaut {price}",
  needCents: "Choisissez dollars ou cents.",
  moved: `{column} ne sert plus à cela${NBSP}: chaque chose vient d'une seule colonne.`,
  allTitle: "Pareil pour tous",
  taxLabel: `Quel genre d'articles est-ce${NBSP}?`,
  taxHint: "Cela fixe la taxe. Vous pourrez la changer pour un article à l'étape suivante.",
  toCheck: "Vérifier les articles",
  comparing: "Comparaison avec votre liste",
  compareFailed: "Nous n'avons pas pu lire votre liste pour comparer. Réessayez.",
  back: "Retour",
  checkTitle: "Vérifiez vos articles",
  checkBody: "Rien n'est enregistré avant la publication, et alors seulement ce qui est prêt.",
  needsTitle: "À régler",
  needsBody: "Réglez-les ou laissez-les de côté. Les autres n'ont pas à les attendre.",
  needsDone: "Tout est réglé.",
  readyTitle: "Prêts",
  readyNone: "Rien n'est prêt pour l'instant.",
  readyBadge: "Prêt",
  outBadge: "Laissé de côté",
  leaveOut: "Laisser de côté",
  leaveOutName: `Laisser de côté${NBSP}: {name}`,
  leaveAll: "Laisser tous ceux-ci de côté",
  putBack: "Remettre",
  putBackName: "Remettre {name}",
  itsNew: "C'en est un autre",
  itsSame: "C'est le même",
  editName: "Modifier {name}",
  done: "OK",
  row: "Ligne {n}",
  p_name: "Il n'a pas de nom.",
  p_nameLong: "Le nom est trop long. 120 caractères au plus.",
  p_price: `Nous ne pouvons pas lire le prix dans «${NBSP}{said}${NBSP}».`,
  p_priceNone: "Il n'a pas de prix.",
  p_size: "Le format est trop long. 40 caractères au plus.",
  p_brand: "La marque est trop longue. 80 caractères au plus.",
  p_description: `La description est trop longue. 1${NBSP}000 caractères au plus.`,
  p_tax: "Choisissez le genre d'article, pour que la bonne taxe soit facturée.",
  p_many: "Votre liste l'a plus d'une fois, à des prix différents. Changez-le là-bas.",
  p_twice:
    "Votre fichier l'a encore, à {price}. Laissez l'un des deux de côté, ou donnez à chacun son format ou sa marque.",
  p_sale:
    "Il est en solde à {price}. Le nouveau prix doit être plus haut, ou mettez d'abord fin au solde dans votre liste.",
  p_alike: `Vous vendez déjà {name}, format {size}. En est-ce un autre${NBSP}?`,
  p_alikeNone: `Vous vendez déjà {name}, sans format. En est-ce un autre${NBSP}?`,
  p_which: `Votre liste a {name} à {price}, et votre fichier l'a en plus d'une marque. Est-ce celui de votre liste${NBSP}?`,
  p_whichBrand: `Votre liste a celui de la marque {brand}, à {price}. Est-ce le même${NBSP}?`,
  p_refused: "Nous n'avons pas pu prendre celui-ci tel quel. Changez-le, ou laissez-le de côté.",
  newPrice: "Nouveau prix",
  sameTitle: "Déjà dans votre liste",
  sameBody: "Le prix est le même, donc rien ne change.",
  twiceNote: "Deux fois dans votre fichier",
  outTitle: "Laissés de côté",
  hiddenTitle: "Masqués dans votre liste",
  hiddenBody:
    "Ils restent masqués, sauf si vous les affichez de nouveau. Un nouveau prix est enregistré dans les deux cas.",
  showAgain: "Afficher de nouveau",
  showAgainName: `Afficher de nouveau${NBSP}: {name}`,
  showAll: "Afficher tous ceux-ci de nouveau",
  shownBadge: "De nouveau affiché",
  cleanedTitle: "Sans leur signe",
  cleanedWas: `Dans votre fichier${NBSP}: «${NBSP}{was}${NBSP}»`,
  cleanedOne:
    "1 article commençait par un signe comme = ou +. Nous avons retiré le signe, pour qu'un tableur ne le prenne jamais pour une formule.",
  cleanedMany:
    "{n} articles commençaient par un signe comme = ou +. Nous avons retiré le signe, pour qu'un tableur ne les prenne jamais pour une formule.",
  publishOne: "Publier {n} article",
  publishMany: "Publier {n} articles",
  allSame: "Tout ce que contient ce fichier est déjà dans votre liste.",
  toColumns: "Changer les colonnes",
  otherFile: "Choisir un autre fichier",
  savingTitle: "Enregistrement de vos articles",
  savingCount: "{n} sur {total} enregistrés",
  savingBody: "Gardez cette page ouverte.",
  savingSlow:
    "Gardez cette page ouverte. Les nouveaux prix passent quelques-uns à la fois, alors il faut quelques minutes pour en changer autant.",
  pausedTitle: "{n} sur {total} sont enregistrés",
  pausedUnsure: `Nous n'avons pas pu confirmer les derniers. Continuez${NBSP}: ce qui est déjà dans votre liste n'est pas ajouté de nouveau.`,
  pausedAway: `Vous avez quitté la page avant que le reste soit enregistré. Continuez${NBSP}: ce qui est déjà dans votre liste n'est pas ajouté de nouveau.`,
  pausedBusy:
    "Un autre onglet enregistre une liste pour ce commerce. Laissez-le finir, puis continuez ici.",
  pausedFull:
    "Ce navigateur n'a pas la place de garder votre liste pendant l'enregistrement, alors nous avons arrêté avant d'en envoyer plus. Divisez votre fichier ou prenez un autre navigateur. Ce qui est déjà dans votre liste n'est pas ajouté de nouveau.",
  carryOn: "Continuer",
  savedTitle: "Enregistrés",
  unsureTitle: "Pas encore confirmés",
  unsavedTitle: "Pas encore enregistrés",
  doneOne: "1 article est enregistré",
  doneMany: "{n} articles sont enregistrés",
  doneNone: "Rien de nouveau n'a été enregistré",
  doneBody: "Ajoutez des photos depuis votre liste quand vous voudrez.",
  doneAdded: "Ajoutés",
  doneUpdated: "Nouveaux prix",
  doneShown: "De nouveau affichés",
  doneSame: "Déjà dans votre liste",
  doneOut: "Laissés de côté",
  leftOne: "1 article reste à régler",
  leftMany: "{n} articles restent à régler",
  leftGo: "Les voir",
  seeList: "Voir votre liste",
  another: "Ajouter un autre fichier",
};

export const IMPORT_TEXT: Readonly<Record<Lang, ImportText>> = { en, fr };

const number = (lang: Lang, n: number): string =>
  new Intl.NumberFormat(lang === "fr" ? "fr-CA" : "en-CA").format(n);

type Counted = "match" | "unused" | "cleaned" | "publish" | "done" | "left";

/** A sentence with its count, one or many as the language has it (French: none is one). */
export function countText(lang: Lang, key: Counted, n: number): string {
  const isOne = new Intl.PluralRules(lang === "fr" ? "fr-CA" : "en-CA").select(n) === "one";
  return fill(IMPORT_TEXT[lang][`${key}${isOne ? "One" : "Many"}`], { n: number(lang, n) });
}

/** "120 of 240", in the sentence that says so. */
export const partText = (
  lang: Lang,
  key: "savingCount" | "pausedTitle",
  n: number,
  total: number,
): string => fill(IMPORT_TEXT[lang][key], { n: number(lang, n), total: number(lang, total) });

/** A column by its name in the file, or by its place when it has none. */
export const columnName = (lang: Lang, name: string, at: number): string =>
  name === "" ? fill(IMPORT_TEXT[lang].column, { n: String(at + 1) }) : short(name);

/** What to settle about an item, with what the file or the store's list says. */
export function problemText(
  lang: Lang,
  problem: Problem,
  item: { name: string; said: string },
): string {
  const t = IMPORT_TEXT[lang];
  const [name, said] = [short(item.name), short(item.said)];
  switch (problem.kind) {
    case "price":
      return said === "" ? t.p_priceNone : fill(t.p_price, { said });
    case "twice":
    case "sale":
      return fill(t[`p_${problem.kind}`], { price: money(problem.cents, lang) });
    case "alike":
      return problem.size === undefined
        ? fill(t.p_alikeNone, { name })
        : fill(t.p_alike, { name, size: short(problem.size) });
    case "which": {
      const price = money(problem.cents, lang);
      return problem.brand === undefined
        ? fill(t.p_which, { name, price })
        : fill(t.p_whichBrand, { brand: short(problem.brand), price });
    }
    default:
      return t[`p_${problem.kind}`];
  }
}
