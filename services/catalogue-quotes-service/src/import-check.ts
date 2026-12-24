import { catalogueQuotesMethods, RESTRICTED_WORDS_MAX } from "@heydovo/contracts";
import type { ImportFlag } from "@heydovo/contracts";
import type { z } from "zod";

import { isPriced } from "./catalogue";
import type { ServiceFields } from "./catalogue";
import { cellText, wholeCents } from "./import-text";
import type {
  DraftFields,
  ImportItemRow,
  ImportRow,
  Listing,
  ProductRow,
  ServiceRow,
} from "./store";

/**
 * How a draft item stands (D-221): the store's product it is, its flags and its state, set by code
 * alone from the draft, the rest of the import and what the store sells. Pure
 * (test/menu-import.test.ts). Where the vendor portal's CSV page has a rule (D-224), it is that one.
 */

type Flag = z.output<typeof ImportFlag>;

/** A name as it is compared: capitals and spaces aside. An accent makes another word (pâte, pâté). */
const nameKey = (name: string | undefined): string => cellText(name ?? "").toLowerCase();
/** "2,5 KG" and "2.5kg" are one size. */
const sizeKey = (size: string | undefined): string =>
  nameKey(size)
    .replace(/\s/g, "")
    .replace(/(\d),(?=\d)/g, "$1.");
const keyOf = (one: { name?: string | undefined; sizeLabel?: string | undefined }): string =>
  `${nameKey(one.name)}\n${sizeKey(one.sizeLabel)}`;
/** Two brands, both known, that are not the same one. */
const isOtherBrand = (a: string | undefined, b: string | undefined): boolean =>
  nameKey(a) !== "" && nameKey(b) !== "" && nameKey(a) !== nameKey(b);

function group<T>(all: readonly T[], keyIn: (one: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const one of all) {
    const key = keyIn(one);
    const had = groups.get(key);
    if (had === undefined) groups.set(key, [one]);
    else had.push(one);
  }
  return groups;
}

/** What an item is checked against: its import, and what the store sells there. */
export interface Against {
  imp: ImportRow;
  listings: Map<string, Listing[]>;
  services: Map<string, ServiceRow[]>;
  /** Whole dollars from here on read as cents, products' and services'; undefined: never. */
  dear: Record<ImportItemRow["kind"], number | undefined>;
  /** The import's items with a name, dropped ones aside. */
  inImport: Map<string, ImportItemRow[]>;
  /** The usual one of the bare whole numbers the file printed, whatever became of those items. */
  usual: Record<ImportItemRow["kind"], number>;
  /** The listings items of this import became: another item is never matched with one of them. */
  taken: Set<string>;
}

const inImportKey = (item: ImportItemRow): string => `${item.kind}\n${keyOf(item.fields)}`;

/** From this many prices on, the store's own list says what its prices are like. */
const ENOUGH = 10;
/** With fewer: $100. */
const DEAR_CENTS = 10_000;
const FAR = 10;
const middle = (all: readonly number[]): number =>
  [...all].sort((a, b) => a - b)[Math.floor(all.length / 2)] ?? 0;

/**
 * Whole dollars from here on read as a till that counts in cents (1299 for $12.99): ten times the
 * store's usual price, or what is said for a store with a short list.
 */
const dearFrom = (own: readonly number[], short: number | undefined): number | undefined =>
  own.length >= ENOUGH ? FAR * middle(own) : short;

const usualIn = (items: readonly ImportItemRow[], kind: ImportItemRow["kind"]): number =>
  middle(items.flatMap((i) => (i.kind === kind ? (wholeCents(i.printedPrice ?? "") ?? []) : [])));

type OfImport = Pick<Against, "inImport" | "usual" | "taken">;
const ofImport = (items: readonly ImportItemRow[]): OfImport => ({
  inImport: group(
    items.filter((i) => i.state !== "dropped" && nameKey(i.fields.name) !== ""),
    inImportKey,
  ),
  usual: { product: usualIn(items, "product"), service: usualIn(items, "service") },
  taken: new Set(items.flatMap((i) => (i.publishedId === undefined ? [] : [i.publishedId]))),
});

export const against = (
  imp: ImportRow,
  items: readonly ImportItemRow[],
  listings: readonly Listing[],
  services: readonly ServiceRow[],
): Against => ({
  imp,
  listings: group(listings, keyOf),
  services: group(services, (s) => nameKey(s.name)),
  dear: {
    product: dearFrom(
      listings.map((l) => l.priceCents),
      DEAR_CENTS,
    ),
    // A trade's $150 is ordinary.
    service: dearFrom(
      services.flatMap((s) => s.priceCents ?? []),
      undefined,
    ),
  },
  ...ofImport(items),
});

/** The same store's list, with the import's items as they are now. */
export const withItems = (on: Against, items: readonly ImportItemRow[]): Against => ({
  ...on,
  ...ofImport(items),
});

/** The same, with these listings as they are now: one that is gone, or moved, is not on the list. */
export function withNow(
  on: Against,
  ids: ReadonlySet<string>,
  now: ReadonlyMap<string, ProductRow>,
): Against {
  const listings = [...on.listings.values()].flat().flatMap((l): Listing[] => {
    if (!ids.has(l.id)) return [l];
    const row = now.get(l.id);
    return row?.locationId === on.imp.locationId ? [row] : [];
  });
  return { ...on, listings: group(listings, keyOf) };
}

/** The other items of the import with its name and size. */
const beside = (on: Against, item: ImportItemRow): ImportItemRow[] =>
  (on.inImport.get(inImportKey(item)) ?? []).filter((o) => o.id !== item.id);

/** What the store said an item is, when it was asked which listing it is ("this is right"). */
const saidToBe = (item: ImportItemRow): string | undefined =>
  item.confirmed.includes("duplicate") ? item.matchedProductId : undefined;

/**
 * The store's products an item can be: the same name and size at that location, never of another
 * brand, nor one that another item of the import is. Its own brand goes before one the list does
 * not name, and those on sale now before the hidden ones.
 */
function fitting(on: Against, item: ImportItemRow): Listing[] {
  const { fields } = item;
  if (item.kind !== "product" || item.isNew || nameKey(fields.name) === "") return [];
  const others = new Set(beside(on, item).map(saidToBe));
  const free = (on.listings.get(keyOf(fields)) ?? []).filter(
    (l) => !on.taken.has(l.id) && !others.has(l.id) && !isOtherBrand(l.brand, fields.brand),
  );
  const said = free.find((l) => l.id === saidToBe(item));
  if (said !== undefined) return [said];
  const brand = nameKey(fields.brand);
  const own = brand === "" ? [] : free.filter((l) => nameKey(l.brand) === brand);
  const near = own.length > 0 ? own : free;
  const shown = near.filter((l) => l.active);
  return shown.length > 0 ? shown : near;
}

/**
 * The store's product the item is. Among several: one whose brand reads the same (none on both
 * too), then one at the same price, then the oldest; the store is asked (`isUnsure`).
 */
export function matchOf(on: Against, item: ImportItemRow): Listing | undefined {
  const { brand, priceCents } = item.fields;
  const score = (l: Listing): number =>
    (nameKey(l.brand) === nameKey(brand) ? 2 : 0) + (l.priceCents === priceCents ? 1 : 0);
  return fitting(on, item).reduce<Listing | undefined>(
    (best, l) => (best === undefined || score(l) > score(best) ? l : best),
    undefined,
  );
}

/**
 * Which of the store's products it is would be a guess: it fits several, or the file has it in
 * several brands and the one it fits names none (D-224 item 6). Until the store says so.
 */
function isUnsure(on: Against, item: ImportItemRow): boolean {
  const [one, ...more] = fitting(on, item);
  if (one === undefined || one.id === saidToBe(item)) return false;
  if (more.length > 0) return true;
  const { brand } = item.fields;
  return (
    nameKey(one.brand) === "" && beside(on, item).some((o) => isOtherBrand(o.fields.brand, brand))
  );
}

/** The store's services of that name, but those items of this import became. */
const namedAs = (on: Against, item: ImportItemRow): ServiceRow[] =>
  item.kind === "product"
    ? []
    : (on.services.get(nameKey(item.fields.name)) ?? []).filter((s) => !on.taken.has(s.id));

/**
 * What a draft says over a listing that exists, which keeps its own spelling of its name and size.
 * A count of 0 is sold out, as on a new one (`asProduct`).
 */
function saidOver({ fields }: ImportItemRow): Omit<DraftFields, "name" | "sizeLabel"> {
  const { name: _, sizeLabel: __, ...said } = fields;
  return said.stockQty === 0 && said.inStock === undefined ? { ...said, inStock: false } : said;
}

/** Whether the listing already says all the draft does. */
export function saysTheSame(listing: object, item: ImportItemRow): boolean {
  const held = listing as Record<string, unknown>;
  return Object.entries(saidOver(item)).every(([field, value]) => held[field] === value);
}

/** The store's service that already says all the draft does. */
export const sameService = (on: Against, item: ImportItemRow): ServiceRow | undefined =>
  namedAs(on, item).find((s) => saysTheSame(s, item));

/** Ten times what the store asks for it, or a tenth. */
const isFar = (cents: number, listing: Listing): boolean =>
  cents >= FAR * listing.priceCents || cents * FAR <= listing.priceCents;

/**
 * Far from what such an item costs. One the store has: from its own price, and nothing else. A new
 * one: whole dollars that read as cents. When the usual one of the file's bare whole numbers reads
 * so, the whole column may be in cents, and each of them is asked about, however small (250 for
 * $2.50).
 */
function isUnusual(on: Against, item: ImportItemRow, match: Listing | undefined): boolean {
  const cents = item.fields.priceCents;
  if (cents === undefined) return false;
  if (match !== undefined) return isFar(cents, match);
  const dear = on.dear[item.kind];
  if (dear === undefined) return false;
  // A price the store has typed since is its own word, not the file's.
  const isWhole = wholeCents(item.printedPrice ?? "") === cents;
  if (isWhole && on.usual[item.kind] >= dear) return true;
  return cents % 100 === 0 && cents >= dear;
}

/** Twice in the import, or (a service) on the store's list by that name and not the same. */
function isTwice(on: Against, item: ImportItemRow): boolean {
  if (nameKey(item.fields.name) === "") return false;
  const { brand } = item.fields;
  if (beside(on, item).some((o) => !isOtherBrand(o.fields.brand, brand))) return true;
  return namedAs(on, item).length > 0 && sameService(on, item) === undefined;
}

const PRODUCT = catalogueQuotesMethods.upsertProduct.input.omit({
  actor: true,
  idempotencyKey: true,
});
const SERVICE = catalogueQuotesMethods.upsertService.input.omit({
  actor: true,
  idempotencyKey: true,
});

/** A text longer than a listing may hold: a draft keeps more, for the store to shorten. */
const isTooLong = ({ fields }: ImportItemRow): boolean =>
  (["name", "description", "brand", "sizeLabel", "unit"] as const).some(
    (k) => fields[k] !== undefined && !PRODUCT.shape[k].safeParse(fields[k]).success,
  );

/**
 * What the item says, with the import's own picks for what it does not. A listing that exists never
 * takes those (a price list cannot change its tax type), so an item matched with one goes without.
 */
export function withPicks(imp: ImportRow, item: ImportItemRow): DraftFields {
  if (item.matchedProductId !== undefined) return item.fields;
  const { defaultCategory, defaultTaxCategory } = imp;
  return {
    ...(defaultCategory === undefined ? {} : { category: defaultCategory }),
    ...(defaultTaxCategory === undefined || item.kind === "service"
      ? {}
      : { taxCategory: defaultTaxCategory }),
    ...item.fields,
  };
}

/** The item as a new listing, checked as `upsertProduct` checks one; undefined: something is missing. */
export function asProduct(imp: ImportRow, item: ImportItemRow) {
  const said = withPicks(imp, item);
  // In stock unless the file says otherwise: the store is adding what it sells.
  const inStock = said.inStock ?? said.stockQty !== 0;
  return PRODUCT.safeParse({ ...said, locationId: imp.locationId, inStock }).data;
}

/**
 * What the draft says over a product the store has, checked the same way: `named` are the fields to
 * change, and no other is touched.
 */
export function asChange(held: ProductRow, item: ImportItemRow) {
  const said = saidOver(item);
  const { id: productId, locationId, name, category, priceCents, taxCategory, inStock } = held;
  const own = { productId, locationId, name, category, priceCents, taxCategory, inStock };
  const { data: fields } = PRODUCT.safeParse({ ...own, ...said });
  return fields === undefined ? undefined : { fields, named: new Set(Object.keys(said)) };
}

/** The same for a service, as `upsertService` checks one. How it is priced is never guessed. */
export function asService(imp: ImportRow, item: ImportItemRow): ServiceFields | undefined {
  const { data } = SERVICE.safeParse(withPicks(imp, item));
  return data !== undefined && isPriced(data) ? data : undefined;
}

const PRICE_FLAGS: readonly Flag[] = ["no_price", "two_prices", "market_price"];

/**
 * The item with its match, flags and state set again. `words` are those that hold it back.
 * `isFresh`: its price is weighed again; otherwise that answer stays, unless the item is another
 * product now, or its product's own price has moved far from it: a ready item does not turn while
 * the rest of the store's list grows.
 */
export function stand(
  on: Against,
  item: ImportItemRow,
  { match, words, isFresh }: { match: Listing | undefined; words: string[]; isFresh: boolean },
): ImportItemRow {
  const { priceCents, pricingType } = item.fields;
  const isSure = (flag: (typeof item.confirmed)[number]) => item.confirmed.includes(flag);
  const isWeighed =
    isFresh ||
    match?.id !== item.matchedProductId ||
    (priceCents !== undefined && match !== undefined && isFar(priceCents, match));
  const isPriceless = pricingType === "hourly" || pricingType === "quote";
  const why = item.flags.find((f) => PRICE_FLAGS.includes(f)) ?? "no_price";
  const flags: Flag[] = [
    ...(priceCents === undefined && !isPriceless ? [why] : []),
    ...(!isSure("unusual_price") &&
    (isWeighed ? isUnusual(on, item, match) : item.flags.includes("unusual_price"))
      ? (["unusual_price"] as const)
      : []),
    ...((!isSure("duplicate") && isTwice(on, item)) || isUnsure(on, item)
      ? (["duplicate"] as const)
      : []),
    ...(isTooLong(item) ? (["too_long"] as const) : []),
    ...(words.length > 0 ? (["restricted_word"] as const) : []),
  ];
  // As many as an answer names; the rest hold it back once those are settled.
  const restrictedWords = words.slice(0, RESTRICTED_WORDS_MAX);
  const next = { ...item, flags, restrictedWords, matchedProductId: match?.id };
  const isWhole =
    match !== undefined ||
    (item.kind === "product" ? asProduct(on.imp, next) : asService(on.imp, next)) !== undefined;
  return { ...next, state: flags.length === 0 && isWhole ? "ready" : "needs_fix" };
}
