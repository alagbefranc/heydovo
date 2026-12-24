/**
 * "Add many at once": the checked list as this tab keeps it, from the check until the last batch is
 * saved. A reload carries on from it, and so does a copy of the tab: the batches it cut go under the
 * same keys. It holds the store's items, so it goes with the tab, when the session ends, and when
 * another store signs in. Pure (test/import-draft.test.ts).
 */
import type { Item, Sorted } from "./import-items";
import type { Approved, Cut, Progress } from "./import-publish";

const KEY = "vp-import";
/** Another number for every change to what is kept: a list an older page wrote is not read. */
const VERSION = 1;

export interface Draft {
  version: typeof VERSION;
  locationId: string;
  /** What new items are filed under: their batches are sent again as they were cut. */
  category: string;
  items: Item[];
  /** What Publish was pressed on, as the store saw it. */
  approved: Approved;
  /** Items that were not ready then, or could not be saved: the store's to settle. */
  left: number[];
  /** How many the store's list had already. */
  same: number;
  progress: Progress;
}

const NO_CHANGES: Approved = { changes: [], batches: [] };

export const newDraft = (locationId: string, category: string, items: Item[]): Draft => ({
  ...{ version: VERSION, locationId, category, items },
  ...{ approved: NO_CHANGES, left: [], same: 0 },
  progress: { saved: {}, refused: [], brands: {} },
});

/** Answers whether it is kept. */
export function keepImport(
  storage: Pick<Storage, "setItem" | "removeItem">,
  draft: Draft,
): boolean {
  try {
    storage.setItem(KEY, JSON.stringify(draft));
    return true;
  } catch {
    // Too large for this browser: an older copy would carry on from the wrong place.
    dropImport(storage);
    return false;
  }
}

export function dropImport(storage: Pick<Storage, "removeItem">): void {
  try {
    storage.removeItem(KEY);
  } catch {
    // Storage refused: nothing was kept there either.
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isText = (v: unknown): v is string => typeof v === "string";
const isNumber = (v: unknown): v is number => typeof v === "number";
const isAll = (v: unknown, is: (one: unknown) => boolean): boolean =>
  Array.isArray(v) && v.every(is);

const TEXTS = [
  "name",
  "size",
  "price",
  "said",
  "description",
  "brand",
  "tax",
  "is",
  "was",
] as const;
const isItem = (v: unknown): boolean =>
  isRecord(v) &&
  isNumber(v["id"]) &&
  TEXTS.every((field) => isText(v[field])) &&
  isAll(v["isNot"], isText) &&
  [v["isOut"], v["isShown"]].every((flag) => typeof flag === "boolean");
const isChange = (v: unknown): boolean =>
  isRecord(v) &&
  (v["kind"] === "add" ||
    (v["kind"] === "price" &&
      isText(v["productId"]) &&
      isNumber(v["was"]) &&
      isNumber(v["cents"])));
const isCut = (v: unknown): boolean => isRecord(v) && isText(v["key"]) && isAll(v["ids"], isNumber);

/** Whether it is a list this page could have written, down to every field the page reads. */
function isDraft(v: unknown): v is Draft {
  if (!isRecord(v) || v["version"] !== VERSION) return false;
  const { approved, progress } = v;
  if (!isRecord(approved) || !isRecord(progress)) return false;
  const { saved, brands, sent } = progress;
  return (
    isText(v["locationId"]) &&
    isText(v["category"]) &&
    isAll(v["items"], isItem) &&
    isAll(
      approved["changes"],
      (one) => isRecord(one) && isNumber(one["id"]) && isChange(one["change"]),
    ) &&
    isAll(approved["batches"], isCut) &&
    isAll(v["left"], isNumber) &&
    isNumber(v["same"]) &&
    isRecord(saved) &&
    isAll(progress["refused"], isNumber) &&
    isRecord(brands) &&
    Object.values(brands).every(isText) &&
    (sent === undefined || (isRecord(sent) && isText(sent["kind"]) && isCut(sent)))
  );
}

/** The kept list, if it is for one of these locations: any other is dropped. */
export function readImport(
  storage: Pick<Storage, "getItem" | "removeItem">,
  locationIds: readonly string[],
): Draft | undefined {
  try {
    const draft: unknown = JSON.parse(storage.getItem(KEY) ?? "null");
    if (isDraft(draft) && locationIds.includes(draft.locationId)) return draft;
  } catch {
    // Not a list, or storage refused.
  }
  dropImport(storage);
  return undefined;
}

const isOver = ({ progress }: Draft, id: number): boolean =>
  progress.saved[id] !== undefined || progress.refused.includes(id);

/** Publish was pressed, and some of it is not saved yet. */
export const isUnderWay = (draft: Draft): boolean =>
  draft.progress.sent !== undefined || draft.approved.changes.some(({ id }) => !isOver(draft, id));

export const approve = (
  draft: Draft,
  sorted: readonly Sorted[],
  /** Cuts the new ones into batches (import-publish.ts `cutBatches`). */
  cut: (items: Item[], category: string) => Cut[],
): Draft => ({
  ...draft,
  approved: {
    changes: sorted.flatMap(({ item: { id }, change }) =>
      change === undefined ? [] : [{ id, change }],
    ),
    batches: cut(
      sorted.flatMap(({ item, change }) => (change?.kind === "add" ? [item] : [])),
      draft.category,
    ),
  },
  left: sorted.filter(({ state }) => state === "needs").map(({ item }) => item.id),
  same: sorted.filter(
    ({ item, state }) => state === "same" && draft.progress.saved[item.id] === undefined,
  ).length,
});

/** Nothing more to send: what is not saved is the store's to look at again. */
export const finish = (draft: Draft): Draft => ({
  ...draft,
  approved: NO_CHANGES,
  left: [
    ...draft.left,
    ...draft.approved.changes
      .map(({ id }) => id)
      .filter((id) => draft.progress.saved[id] === undefined),
  ],
});

/** How it stands: the items saved, the ones not sent, and the batch nobody has heard back about. */
export function outcomeOf(
  draft: Draft,
): Record<"added" | "updated" | "shown" | "same" | "out", number> &
  Record<"saved" | "unsaved" | "unsure", Item[]> {
  const { saved, sent } = draft.progress;
  const count = (as: string): number => Object.values(saved).filter((one) => one === as).length;
  const asked = new Set(draft.approved.changes.map(({ id }) => id));
  const isUnsure = (id: number): boolean => sent?.ids.includes(id) === true && !isOver(draft, id);
  return {
    added: count("added"),
    updated: count("updated"),
    shown: count("shown"),
    same: draft.same + count("same"),
    out: draft.items.filter(({ isOut }) => isOut).length,
    saved: draft.items.filter(({ id }) => saved[id] !== undefined),
    unsure: draft.items.filter(({ id }) => isUnsure(id)),
    unsaved: draft.items.filter(({ id }) => asked.has(id) && !isOver(draft, id) && !isUnsure(id)),
  };
}

/** The same change to each of these; one the service refused may be asked about again. */
export function edit(draft: Draft, ids: readonly number[], change: Partial<Item>): Draft {
  const which = new Set(ids);
  return {
    ...draft,
    items: draft.items.map((item) => (which.has(item.id) ? { ...item, ...change } : item)),
    progress: {
      ...draft.progress,
      refused: draft.progress.refused.filter((id) => !which.has(id)),
    },
  };
}
