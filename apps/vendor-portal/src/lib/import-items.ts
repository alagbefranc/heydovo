/**
 * "Add many at once": a file's rows as items, what each still needs, and how it stands against what
 * the store already sells. Pure (test/import-items.test.ts). A file is untrusted data: its text is
 * only ever text, a price that is not plainly one price is asked for, and nothing is worked out
 * about tax, allergens or age limits.
 */
import { LONGEST, type ProductRow, centsText, priceOf } from "./catalogue";
import type { Lang } from "./i18n";
import type { Choice, Field, Sheet } from "./import-sheet";

/** Its first sign makes a spreadsheet read a cell as a formula, in any width it is written. */
const STARTS_FORMULA = /^[=+\-@＝＋－＠\s\u200c\u200d]+/;

const tidy = (raw: string): string =>
  raw
    .normalize("NFC")
    // The two joiners are part of how some alphabets are written; no other unseen mark is.
    .replace(/(?![\u200c\u200d])\p{Cf}/gu, "")
    .replace(/[\p{Cc}\s]+/gu, " ")
    .trim()
    // How a spreadsheet keeps the zeros in front of a code.
    .replace(/^="([^"]*)"$/, "$1");

/**
 * A cell, or a field the store typed over it, as the text that is saved: one line, nothing unseen,
 * and never with a sign in front that would start a formula. The list can be exported one day, and
 * opening it must not run what somebody put in a file.
 */
export const cellText = (raw: string): string => tidy(raw).replace(STARTS_FORMULA, "");

/** A whole number of thousands, with the comma or point that is not its decimal one. */
const GROUPED = [
  /^(\d{1,3}(?: \d{3})+)(?:[.,](\d{1,2}))?$/,
  /^(\d{1,3}(?:,\d{3})+)\.(\d{1,2})$/,
  /^(\d{1,3}(?:\.\d{3})+),(\d{1,2})$/,
];

/**
 * One price in dollars as cents, or undefined: "1,299" can be a thousand or three decimals, "2/$5"
 * is an offer, another currency is not ours to turn into dollars. Those are asked, never guessed.
 */
export function cellCents(
  raw: string,
  /** Excel keeps it as a number: its point is a decimal one, and it is shown to the cent. */
  isNumber = false,
): number | undefined {
  const text = tidy(raw)
    .replace(/^(?:CAD|CA|C)?\s*\$\s*|^CAD\s*/i, "")
    .replace(/\s*\$?\s*(?:CAD)?$/i, "")
    // Tills keep four decimals.
    .replace(/^(\d+[.,]\d{2})00+$/, "$1")
    .replace(/^[.,](?=\d{1,2}$)/, "0.");
  if (isNumber) return priceOf((Math.round(Number(text) * 100 + 1e-6) / 100).toFixed(2));
  for (const shape of GROUPED) {
    const m = shape.exec(text);
    if (m !== null) return priceOf(`${(m[1] ?? "").replace(/\D/g, "")}.${m[2] ?? "0"}`);
  }
  return text.includes("$") ? undefined : priceOf(text);
}

/** A bare whole number: what a till that counts in cents writes, and dollars without cents too. */
const WHOLE = /^\d+(?: \d{3})*$/;

/** One of those as a price in cents: "499" is $4.99. */
function centsOf(raw: string): number | undefined {
  const text = tidy(raw);
  return WHOLE.test(text)
    ? priceOf((Number(text.replaceAll(" ", "")) / 100).toFixed(2))
    : undefined;
}

/** From this many items on, a store's own list says what its prices are like. */
const ENOUGH = 10;
/** Without one: whole numbers whose usual one is this many dollars are more likely cents. */
const DEAR_CENTS = 10_000;
const middle = (all: readonly number[]): number =>
  [...all].sort((a, b) => a - b)[Math.floor(all.length / 2)] ?? 0;

/**
 * Whether to ask if the file's prices are in cents (499 for $4.99): each one is a bare whole
 * number, and the usual one (the middle of them all) read as dollars is ten times the usual one on
 * the store's own list or more; for a store with fewer than 10 items, $100 or more. Answers that
 * usual one as a number, to ask with. Asked once for the whole column, never decided here.
 */
export function maybeCents(
  { rows }: Sheet,
  choices: readonly Choice[],
  held: readonly ProductRow[],
): number | undefined {
  const at = choices.indexOf("price");
  const cells = rows.map(({ cells }) => tidy(cells[at] ?? ""));
  const whole = cells.filter((cell) => WHOLE.test(cell));
  const isPlain = cells.some((cell) => !WHOLE.test(cell) && cellCents(cell) !== undefined);
  if (whole.length === 0 || isPlain) return undefined;
  const usual = middle(whole.map((cell) => Number(cell.replaceAll(" ", ""))));
  const own = held.map(({ priceCents }) => priceCents);
  const isDear = usual * 100 >= (own.length < ENOUGH ? DEAR_CENTS : 10 * middle(own));
  return isDear ? usual : undefined;
}

/** A text cut short where it is only shown: a cell can be as long as a file. */
export function short(text: string, most = 80): string {
  // By letters, not halves of one; and only as many as can matter.
  const letters = Array.from(text.slice(0, 2 * (most + 1)));
  return letters.length > most
    ? `${letters
        .slice(0, most - 1)
        .join("")
        .trimEnd()}…`
    : text;
}

/** One row of the file, as its fields hold it: the store can type over any of them. */
export interface Item {
  /** Its row in the file. */
  id: number;
  name: string;
  size: string;
  /** Empty when the file's could not be read; what it says is `said`. */
  price: string;
  said: string;
  description: string;
  brand: string;
  /** Empty until chosen. */
  tax: string;
  /** The store leaves it out. */
  isOut: boolean;
  /** The one on its list that the store says this is, whatever its brand; empty until it does. */
  is: string;
  /** Ones on its list that it says this is not. */
  isNot: string[];
  /** The store hid it on its list, and wants it shown again. */
  isShown: boolean;
  /** What one of its texts was, when a sign was taken off its front; else empty. */
  was: string;
}

export function itemsOf(
  sheet: Sheet,
  choices: readonly Choice[],
  {
    tax,
    lang,
    isCents = false,
  }: { tax: string; lang: Lang; /** The file's prices are in cents. */ isCents?: boolean },
): Item[] {
  return sheet.rows.map(({ line, cells, numbers }) => {
    const cell = (field: Field): string => cells[choices.indexOf(field)] ?? "";
    const text = { name: cell("name"), size: cell("size") };
    const more = { description: cell("description"), brand: cell("brand") };
    const price = cell("price");
    const cents = isCents ? centsOf(price) : cellCents(price, numbers?.has(price));
    const signed = Object.values({ ...text, ...more }).find((raw) => cellText(raw) !== tidy(raw));
    return {
      id: line,
      name: cellText(text.name),
      size: cellText(text.size),
      price: centsText(cents, lang),
      said: cents === undefined ? short(tidy(price), 60) : "",
      description: cellText(more.description),
      brand: cellText(more.brand),
      tax,
      ...{ isOut: false, is: "", isNot: [], isShown: false },
      was: signed === undefined ? "" : short(tidy(signed)),
    };
  });
}

/** What the store typed over an item, as the item keeps it. */
export function typed(values: Partial<Pick<Item, Field | "tax">>, lang: Lang): Partial<Item> {
  const { price, tax, ...texts } = values;
  const cents = price === undefined ? undefined : cellCents(price);
  return {
    ...Object.fromEntries(Object.entries(texts).map(([field, text]) => [field, cellText(text)])),
    ...(tax === undefined ? {} : { tax }),
    ...(price === undefined
      ? {}
      : cents === undefined
        ? { price, said: short(tidy(price), 60) }
        : { price: centsText(cents, lang), said: "" }),
  };
}

/** What the store must settle before an item can be saved. */
export type Problem =
  | { kind: "name" | "nameLong" | "price" | "size" | "brand" | "description" | "tax" | "many" }
  /** The service would not take it. */
  | { kind: "refused" }
  /** In the file again, at this price. */
  | { kind: "twice"; cents: number }
  /** On sale in the store's list, at this price: the new one must be above it. */
  | { kind: "sale"; cents: number }
  /** In the store's list by this name, where only one of the two has a size. */
  | { kind: "alike"; size: string | undefined; ids: string[] }
  /**
   * In the store's list by this name and size, at this price, and perhaps from another brand: from
   * this one, or (undefined) the file has it in two and the list does not say which it holds.
   */
  | { kind: "which"; id: string; cents: number; brand: string | undefined };

/** What saving it does. */
export type Change =
  | { kind: "add" }
  /** A new price, being shown again after the store hid it, or both. */
  | { kind: "price"; productId: string; was: number; cents: number; isShown?: true };

export interface Sorted {
  item: Item;
  state: "needs" | "ready" | "same" | "out";
  problems: Problem[];
  change?: Change;
  /** The one it is in the store's list. */
  held?: ProductRow;
  /** Skipped because the file has it already, further up. */
  isTwice?: boolean;
}

/** What saving has found so far (import-publish.ts). */
export interface Found {
  /** Items that are saved. */
  saved: Readonly<Record<number, unknown>>;
  /** Items the service would not take. */
  refused: readonly number[];
  /** The brand of a product on the store's list, where it was another one than the file's. */
  brands: Readonly<Record<string, string>>;
}
const NOTHING: Found = { saved: {}, refused: [], brands: {} };

/** A name as it is compared: capitals and spaces aside. An accent makes it another word (pâte, pâté). */
const nameKey = (name: string): string => cellText(name).toLowerCase();
const sizeKey = (size: string): string =>
  cellText(size)
    .toLowerCase()
    .replace(/\s/g, "")
    .replace(/(\d),(?=\d)/g, "$1.");

/** Two brands, both known, that are not the same one. */
export const isOtherBrand = (a: string, b: string): boolean =>
  nameKey(a) !== "" && nameKey(b) !== "" && nameKey(a) !== nameKey(b);
const pricesOf = (all: readonly (number | undefined)[]): string => [...all].sort().join();

function group<T>(all: readonly T[], keyOf: (one: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const one of all) {
    const key = keyOf(one);
    const had = groups.get(key);
    if (had === undefined) groups.set(key, [one]);
    else had.push(one);
  }
  return groups;
}

const isTooLong = (item: Item, field: keyof typeof LONGEST): boolean =>
  cellText(item[field]).length > LONGEST[field];

/**
 * Each item as it stands, in the file's order: `held` is what the store sells at the location the
 * file is for. The same item is the same name and size. One the store has at the same price is
 * skipped; at another price only the price changes; one it does not have is added. The list does
 * not say brands, so where one can be the other the store is asked, and a save looks at the brand
 * before it writes. One the service has refused is asked about, not sent again as it is.
 */
export function sortItems(
  items: readonly Item[],
  held: readonly ProductRow[],
  found: Found = NOTHING,
): Sorted[] {
  const heldByName = group(held, (row) => nameKey(row.name));
  const inFile = group(
    items.filter((item) => !item.isOut),
    (item) => `${nameKey(item.name)}\n${sizeKey(item.size)}`,
  );
  const isSaved = ({ id }: Item): boolean => found.saved[id] !== undefined;
  return items.map((item) => {
    if (item.isOut) return { item, state: "out", problems: [] };
    if (isSaved(item)) return { item, state: "same", problems: [] };
    const name = nameKey(item.name);
    const size = sizeKey(item.size);
    const cents = cellCents(item.price);
    const needs = (...problems: Problem[]): Sorted => ({ item, state: "needs", problems });
    if (name === "") return needs({ kind: "name" });

    const again = (inFile.get(`${name}\n${size}`) ?? []).filter(({ id }) => id !== item.id);
    // Another brand of it is another item; without a brand on both, it can be the same one.
    const others = again.filter(({ brand }) => isOtherBrand(brand, item.brand));
    const rivals = again.filter((one) => !others.includes(one));
    const other =
      rivals.map(({ price }) => cellCents(price)).find((c) => c !== cents) ??
      // Two brands cannot both be the one on the list.
      others
        .filter(({ is }) => is !== "" && is === item.is)
        .map(({ price }) => cellCents(price))[0];
    if (cents !== undefined && other !== undefined) return needs({ kind: "twice", cents: other });
    const isTwice = rivals.some(({ id }) => id < item.id);

    const byName = (heldByName.get(name) ?? []).filter(({ id }) => !item.isNot.includes(id));
    const bySize = byName.filter((row) => sizeKey(row.sizeLabel ?? "") === size);
    const shown = bySize.filter(({ active }) => active);
    const mine = (shown.length > 0 ? shown : bySize).filter(
      ({ id }) => item.is === "" || item.is === id,
    );
    // Those of the other brands: the store said so, or they were only just saved.
    const taken = others.filter((one) => isSaved(one) || mine.some(({ id }) => id === one.is));
    const [one] = item.is === "" && taken.length >= mine.length ? [] : mine;
    if (one !== undefined) {
      if (cents === undefined) return needs({ kind: "price" });
      if (mine.length > 1) {
        const isAll = mine.every(({ priceCents }) => priceCents === cents);
        // The list has each of the file's brands at its price, whichever is which.
        const isSame =
          pricesOf([cents, ...others.map(({ price }) => cellCents(price))]) ===
          pricesOf(mine.map(({ priceCents }) => priceCents));
        return isAll || isSame
          ? { item, state: "same", problems: [], held: one }
          : needs({ kind: "many" });
      }
      const brand = found.brands[one.id];
      const isAsked = brand === undefined ? others.length > 0 : isOtherBrand(brand, item.brand);
      if (isAsked && item.is !== one.id)
        return { ...needs({ kind: "which", id: one.id, cents: one.priceCents, brand }), held: one };
      const isShown = item.isShown && !one.active;
      if (cents === one.priceCents && !isShown)
        return { item, state: "same", problems: [], held: one };
      if (isTwice) return { item, state: "same", problems: [], isTwice };
      if (one.salePriceCents !== undefined && cents <= one.salePriceCents)
        return { ...needs({ kind: "sale", cents: one.salePriceCents }), held: one };
      if (found.refused.includes(item.id)) return { ...needs({ kind: "refused" }), held: one };
      const change: Change = {
        ...{ kind: "price", productId: one.id, was: one.priceCents, cents },
        ...(isShown ? { isShown } : {}),
      };
      return { item, state: "ready", problems: [], change, held: one };
    }

    const problems: Problem[] = [];
    if (isTooLong(item, "name")) problems.push({ kind: "nameLong" });
    if (cents === undefined) problems.push({ kind: "price" });
    for (const field of ["size", "brand", "description"] as const)
      if (isTooLong(item, field)) problems.push({ kind: field });
    if (item.tax === "") problems.push({ kind: "tax" });
    const alike = byName.filter(
      (row) => row.active && (sizeKey(row.sizeLabel ?? "") === "") !== (size === ""),
    );
    if (alike.length > 0)
      problems.push({
        ...{ kind: "alike", size: alike[0]?.sizeLabel, ids: alike.map(({ id }) => id) },
      });
    if (problems.length > 0) return needs(...problems);
    if (isTwice) return { item, state: "same", problems: [], isTwice };
    if (found.refused.includes(item.id)) return needs({ kind: "refused" });
    return { item, state: "ready", problems: [], change: { kind: "add" } };
  });
}
