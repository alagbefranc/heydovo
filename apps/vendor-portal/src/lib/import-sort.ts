/**
 * "Add many at once": how each draft stands on the check. What holds an item back is the service's
 * to say (its flags, D-221); this names the thing to settle, with what the store needs to see. Four
 * things more are the page's: a price under the item's sale, an item like one on the list but for its
 * size, one of another brand than the list has, and one the store has hidden. Pure
 * (test/import-draft.test.ts).
 */
import { LONGEST, type ProductRow } from "./catalogue";
import type { DraftItem } from "./import-draft";
import { group, isOtherBrand, itemKey, nameKey } from "./import-items";

/** What the store must settle before an item can be saved. */
export type Problem =
  | { kind: "name" | "nameLong" | "price" | "size" | "brand" | "description" | "tax" }
  /** The service would not take it. */
  | { kind: "refused" }
  /** The price looks high: for a new item, or for one the store sells at `was`. */
  | { kind: "unusual"; was: number | undefined }
  /** In the list again, at this price when it has one. */
  | { kind: "twice"; cents: number | undefined }
  /** On sale in the store's list, at this price: the new one must be above it. */
  | { kind: "sale"; cents: number }
  /** In the store's list by this name, where only one of the two has a size. */
  | { kind: "alike"; size: string | undefined }
  /**
   * In the store's list by this name and size, at this price: from this other brand, more than once,
   * or neither, and the file has it in two brands.
   */
  | { kind: "which"; cents: number; isMany: boolean; brand?: string }
  /** Words for age-restricted goods, each to be changed or called a mistake. */
  | { kind: "word"; words: string[] };

/** What publishing it does. */
export type Change =
  | { kind: "add" }
  /** A new price, being shown again after the store hid it, or both. */
  | { kind: "price"; was: number; cents: number; isShown?: true };

export interface Sorted {
  item: DraftItem;
  /** `same`: publishing it changes nothing the store would see. `saved`: it is published. */
  state: "needs" | "ready" | "same" | "out" | "saved";
  problems: Problem[];
  change?: Change;
  /** The one it is in the store's list. */
  held?: ProductRow;
}

/** What the store said on this page, that a draft has no place for; and what the page found out. */
export interface Said {
  /** Items hidden on the list, to be shown again. */
  shown: ReadonlySet<string>;
  /** Items that are not the one like it on the list. */
  others: ReadonlySet<string>;
  /** Items the service did not take as they are. */
  refused: ReadonlySet<string>;
  /** The brands of products on the list, by product ("" for none), where that is the question. */
  brands: ReadonlyMap<string, string>;
}

const PRICE_FLAGS = ["no_price", "two_prices", "market_price"];

/** The store's list as an item is held against it. */
function listed(items: readonly DraftItem[], held: readonly ProductRow[]) {
  const byId = new Map(held.map((row) => [row.id, row]));
  const byName = group(held, (row) => nameKey(row.name));
  /** Those that are one of these items already. */
  const taken = new Set(
    items.flatMap(({ state, matchedId, publishedId }) =>
      state === "dropped" ? [] : [publishedId ?? matchedId],
    ),
  );
  const free = (name: string): ProductRow[] =>
    (byName.get(nameKey(name)) ?? []).filter(({ id }) => !taken.has(id));
  return {
    byId,
    /** The ones of its name and size: those it sells, else those it has hidden. */
    likes: ({ name, size }: DraftItem, rows = byName.get(nameKey(name)) ?? []): ProductRow[] => {
      const all = rows.filter(
        (row) => itemKey(row.name, row.sizeLabel ?? "") === itemKey(name, size),
      );
      const shown = all.filter(({ active }) => active);
      return shown.length > 0 ? shown : all;
    },
    free,
  };
}

/** Whether a product on the list may be this one under another brand: the service matched none. */
const mayBeOther = ({ state, matchedId, brand, name, id }: DraftItem, { others }: Said): boolean =>
  (state === "ready" || state === "needs_fix") &&
  matchedId === undefined &&
  name !== "" &&
  brand !== "" &&
  !others.has(id);

/**
 * Held back by nothing but a price that looks high, so it can be called right with others. One far
 * below what the store asks now is not: it is asked about by itself.
 */
export const isJustHigh = ({ item, problems }: Sorted): boolean =>
  problems.length > 0 &&
  problems.every(
    (one) => one.kind === "unusual" && (one.was === undefined || (item.cents ?? 0) > one.was),
  );

/** Products whose brand has to be read before these items can be sorted: the list does not say it. */
export function unreadBrands(
  items: readonly DraftItem[],
  held: readonly ProductRow[],
  said: Said,
): string[] {
  const list = listed(items, held);
  const ids = items.flatMap((item) =>
    mayBeOther(item, said) ? list.likes(item, list.free(item.name)).map(({ id }) => id) : [],
  );
  return [...new Set(ids)].filter((id) => !said.brands.has(id));
}

/** Each item as it stands, in the order they came; `held` is what the store sells at that location. */
export function sortItems(
  items: readonly DraftItem[],
  held: readonly ProductRow[],
  said: Said,
): Sorted[] {
  const list = listed(items, held);
  const inList = group(
    items.filter(({ state }) => state !== "dropped"),
    ({ importId, name, size }) => `${importId}\n${itemKey(name, size)}`,
  );
  return items.map((item) => {
    if (item.state === "dropped") return { item, state: "out", problems: [] };
    if (item.state === "published") return { item, state: "saved", problems: [] };
    const { name, size, brand, cents, tax, flags, words } = item;
    const on = item.matchedId === undefined ? undefined : list.byId.get(item.matchedId);
    const problems: Problem[] = [];

    if (name === "") problems.push({ kind: "name" });
    if (name.length > LONGEST.name) problems.push({ kind: "nameLong" });
    if (cents === undefined || flags.some((flag) => PRICE_FLAGS.includes(flag)))
      problems.push({ kind: "price" });
    for (const field of ["size", "brand", "description"] as const)
      if (item[field].length > LONGEST[field]) problems.push({ kind: field });
    if (tax === "" && on === undefined) problems.push({ kind: "tax" });
    if (flags.includes("unusual_price")) problems.push({ kind: "unusual", was: on?.priceCents });

    if (flags.includes("duplicate")) {
      const twin = (inList.get(`${item.importId}\n${itemKey(name, size)}`) ?? []).find(
        (one) => one !== item && !isOtherBrand(one.brand, brand),
      );
      if (twin !== undefined) problems.push({ kind: "twice", cents: twin.cents });
      else if (on !== undefined)
        problems.push({
          ...{ kind: "which", cents: on.priceCents },
          isMany: list.likes(item).length > 1,
        });
    } else if (on === undefined && name !== "" && !said.others.has(item.id)) {
      const free = list.free(name);
      const other = mayBeOther(item, said)
        ? list.likes(item, free).find(({ id }) => {
            const known = said.brands.get(id);
            return known === undefined || isOtherBrand(known, brand);
          })
        : undefined;
      const alike = free.find(
        (row) => row.active && ((row.sizeLabel ?? "") === "") !== (size === ""),
      );
      if (other !== undefined)
        problems.push({
          ...{ kind: "which", cents: other.priceCents, isMany: false },
          brand: said.brands.get(other.id) ?? "",
        });
      else if (alike !== undefined) problems.push({ kind: "alike", size: alike.sizeLabel });
    }
    const sale = on?.salePriceCents;
    if (sale !== undefined && cents !== undefined && cents <= sale)
      problems.push({ kind: "sale", cents: sale });
    if (words.length > 0) problems.push({ kind: "word", words });
    // Something this page has no name for, or that only the service saw.
    if (problems.length === 0 && (item.state === "needs_fix" || said.refused.has(item.id)))
      problems.push({ kind: "refused" });

    const one = { item, problems, ...(on === undefined ? {} : { held: on }) };
    if (problems.length > 0 || cents === undefined) return { ...one, state: "needs" };
    if (on === undefined) return { ...one, state: "ready", change: { kind: "add" } };
    const isShown = said.shown.has(item.id) && !on.active;
    if (cents === on.priceCents && !isShown) return { ...one, state: "same" };
    return {
      ...{ ...one, state: "ready" },
      change: {
        ...{ kind: "price", was: on.priceCents, cents },
        ...(isShown ? { isShown } : {}),
      },
    };
  });
}
