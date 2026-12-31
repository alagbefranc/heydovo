/**
 * "Add many at once": a file's rows as items, and which of them the store has to look at. What each
 * still needs is the service's to say, once it holds them as drafts (import-draft.ts). Pure
 * (test/import-items.test.ts). A file is untrusted data: its text is only ever text, a price that is
 * not plainly one price is asked for, and nothing is worked out about tax, allergens or age limits.
 */
import { type ProductRow, priceOf } from "./catalogue";
import type { Choice, Field, Sheet } from "./import-sheet";

/** Its first sign makes a spreadsheet read a cell as a formula, in any width it is written. */
const STARTS_FORMULA = /^[=+\-@＝＋－＠\s\u200c\u200d]+/;

const tidy = (raw: string): string =>
  raw
    .normalize("NFC")
    // The two joiners are part of how some alphabets are written; no other unseen mark is.
    .replace(/(?![\u200c\u200d])[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, "")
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

/** As the service keeps a text (packages/contracts plainLine): without the joiners either. */
const plain = (text: string): string => text.replace(/[\u200c\u200d]/g, "");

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

/** One row of the file, its columns matched. */
export interface FileItem {
  /** Its row in the file. */
  row: number;
  name: string;
  size: string;
  brand: string;
  description: string;
  /** Unknown when what the file says is not plainly one price. */
  cents: number | undefined;
  /** The price as the file says it, cut short. */
  said: string;
  /** What one of its texts was, when a sign was taken off its front; else empty. */
  was: string;
}

export function itemsOf(
  sheet: Sheet,
  choices: readonly Choice[],
  { isCents = false }: { /** The file's prices are in cents. */ isCents?: boolean } = {},
): FileItem[] {
  return sheet.rows.map(({ line, cells, numbers }) => {
    const cell = (field: Field): string => cells[choices.indexOf(field)] ?? "";
    const raw = {
      ...{ name: cell("name"), size: cell("size") },
      ...{ description: cell("description"), brand: cell("brand") },
    };
    const price = cell("price");
    const signed = Object.values(raw).find((text) => cellText(text) !== tidy(text));
    return {
      row: line,
      ...{ name: cellText(raw.name), size: cellText(raw.size) },
      ...{ description: cellText(raw.description), brand: cellText(raw.brand) },
      cents: isCents ? centsOf(price) : cellCents(price, numbers?.has(price)),
      said: short(plain(tidy(price)), 60),
      was: signed === undefined ? "" : short(tidy(signed)),
    };
  });
}

/** A name as it is compared: capitals and spaces aside. An accent makes it another word (pâte, pâté). */
export const nameKey = (name: string): string => plain(cellText(name)).toLowerCase();
export const sizeKey = (size: string): string =>
  plain(cellText(size))
    .toLowerCase()
    .replace(/\s/g, "")
    .replace(/(\d),(?=\d)/g, "$1.");
/** The same item is the same name and size. */
export const itemKey = (name: string, size: string): string => `${nameKey(name)}\n${sizeKey(size)}`;

/** Two brands, both known, that are not the same one. */
export const isOtherBrand = (a: string, b: string): boolean =>
  nameKey(a) !== "" && nameKey(b) !== "" && nameKey(a) !== nameKey(b);

export function group<T>(all: readonly T[], keyOf: (one: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const one of all) {
    const key = keyOf(one);
    const had = groups.get(key);
    if (had === undefined) groups.set(key, [one]);
    else had.push(one);
  }
  return groups;
}

/** A file's items against what the store sells (`held`) at the location it is for. */
export interface Compared {
  /** The ones to check and publish. */
  send: FileItem[];
  /** On the store's list already, at the same price. */
  same: FileItem[];
  /** The same as one further up in the file. */
  twice: FileItem[];
  /** Rows with neither a name nor a price. */
  blank: number[];
}

/**
 * What of a file the store has to look at, each part in the file's order: the rows that would change
 * nothing are set aside here, and never sent. An item it has already keeps its own description:
 * only the price is taken from the file. One it has hidden is sent at any price: it can be shown
 * again. The list does not say brands, so two of the file's that fit one listing are both sent.
 */
export function compare(items: readonly FileItem[], held: readonly ProductRow[]): Compared {
  const heldByKey = group(held, (row) => itemKey(row.name, row.sizeLabel ?? ""));
  const keyOf = (item: FileItem): string => itemKey(item.name, item.size);
  const inFile = group(items, keyOf);
  const out: Compared = { send: [], same: [], twice: [], blank: [] };
  for (const item of items) {
    const { name, brand, cents, said } = item;
    if (name === "") {
      if (cents === undefined && said === "") out.blank.push(item.row);
      else out.send.push(item);
      continue;
    }
    const listed = heldByKey.get(keyOf(item)) ?? [];
    const again = (inFile.get(keyOf(item)) ?? []).filter((one) => one !== item);
    // Another brand of it is another item; without a brand on both, it can be the same one.
    const others = again.filter((one) => isOtherBrand(one.brand, brand));
    const rivals = again.filter((one) => !others.includes(one));
    if (cents !== undefined && rivals.every((one) => one.cents === cents)) {
      const shown = listed.filter(({ active }) => active);
      const priced = new Map(others.map((one) => [nameKey(one.brand), one.cents]));
      const isListed =
        shown.length > 0 &&
        (priced.size === 0
          ? shown.every(({ priceCents }) => priceCents === cents)
          : // The list has each of the file's brands at its price, whichever is which.
            pricesOf([cents, ...priced.values()]) ===
            pricesOf(shown.map(({ priceCents }) => priceCents)));
      if (isListed) {
        out.same.push(item);
        continue;
      }
    }
    if (cents !== undefined && rivals.some((one) => one.row < item.row && one.cents === cents)) {
      out.twice.push(item);
      continue;
    }
    out.send.push(listed.length === 0 ? item : { ...item, description: "" });
  }
  return out;
}

const pricesOf = (all: readonly (number | undefined)[]): string => [...all].sort().join();
