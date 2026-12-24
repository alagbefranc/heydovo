/**
 * "Add many at once": the drafts a file became in catalogue-quotes-service (D-221), read back and
 * answered. The service keeps them, checks them again at each change and publishes them, once each
 * whoever asks: a published item can never be published or changed again, and every write here goes
 * under a key that its retries keep. How an item stands on the check is import-sort.ts's to say. Pure
 * but for the door it is given (test/import-draft.test.ts).
 */
import { type FormError, LONGEST, readProduct, shownBody } from "./catalogue";
import { type Came, type Door, type Stop, ask } from "./import-door";
import { cellCents, cellText } from "./import-items";
import type { Field } from "./import-sheet";

type Raw = Record<string, unknown>;

/**
 * Every field a save sends (packages/contracts `saveImportItem`): a save says the whole item, and one
 * left out is cleared, so those the page does not show go back as they came.
 */
export const DRAFT_FIELDS = [
  ...["kind", "name", "description", "category", "priceCents"],
  ...["brand", "sizeLabel", "unit", "taxCategory", "inStock", "stockQty"],
  ...["pricingType", "hourlyRateCents", "calloutFeeCents"],
];

export interface DraftItem {
  importId: string;
  id: string;
  /** Where the page of its list that holds it starts; none for the first. */
  page: string | undefined;
  state: "needs_fix" | "ready" | "published" | "dropped";
  /** As the service has them, all of them. */
  fields: Raw;
  name: string;
  size: string;
  brand: string;
  description: string;
  /** Empty until chosen. */
  tax: string;
  cents: number | undefined;
  /** The price as the file said it. */
  said: string;
  flags: string[];
  /** The words that hold it back. */
  words: string[];
  /** The product of the store's that it would change. */
  matchedId: string | undefined;
  /** The product it became. */
  publishedId: string | undefined;
}

/** A list the store has not finished. */
export interface Unfinished {
  importId: string;
  locationId: string;
  needs: number;
  ready: number;
  saved: number;
  startedAt: string;
  /** When the service deletes it. */
  expiresAt: string;
}
export interface Draft extends Unfinished {
  status: string;
  items: DraftItem[];
}

const isRecord = (v: unknown): v is Raw => typeof v === "object" && v !== null;
const textOf = (v: unknown): string => (typeof v === "string" ? v : "");
const maybe = (v: unknown): string | undefined => (textOf(v) === "" ? undefined : textOf(v));
const countOf = (v: unknown): number => (typeof v === "number" ? v : 0);
const textsOf = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((one): one is string => typeof one === "string") : [];

const STATES: readonly unknown[] = ["needs_fix", "ready", "published", "dropped"];

function readItem(answer: unknown, importId: string, page: string | undefined) {
  if (!isRecord(answer)) return undefined;
  const { itemId, state, priceCents } = answer;
  if (typeof itemId !== "string" || !STATES.includes(state)) return undefined;
  const fields = Object.fromEntries(
    DRAFT_FIELDS.flatMap((key) => (answer[key] === undefined ? [] : [[key, answer[key]]])),
  );
  const item: DraftItem = {
    ...{ importId, id: itemId, page, fields },
    state: state as DraftItem["state"],
    ...{ name: textOf(answer["name"]), size: textOf(answer["sizeLabel"]) },
    ...{ brand: textOf(answer["brand"]), description: textOf(answer["description"]) },
    tax: textOf(answer["taxCategory"]),
    cents: typeof priceCents === "number" ? priceCents : undefined,
    said: textOf(answer["printedPrice"]),
    ...{ flags: textsOf(answer["flags"]), words: textsOf(answer["restrictedWords"]) },
    matchedId: maybe(answer["matchedProductId"]),
    publishedId: maybe(answer["publishedId"]),
  };
  return item;
}

function readHead(answer: unknown): (Unfinished & { status: string }) | undefined {
  if (!isRecord(answer) || !isRecord(answer["counts"])) return undefined;
  const { importId, locationId, counts } = answer;
  if (typeof importId !== "string" || typeof locationId !== "string") return undefined;
  return {
    ...{ importId, locationId, status: textOf(answer["status"]) },
    ...{ needs: countOf(counts["needsFix"]), ready: countOf(counts["ready"]) },
    saved: countOf(counts["published"]),
    ...{ startedAt: textOf(answer["createdAt"]), expiresAt: textOf(answer["expiresAt"]) },
  };
}

/** All of them: a store has at most ten open (packages/contracts IMPORT_MAX_OPEN). Newest first. */
export const unfinished = (door: Door): Promise<Came<Unfinished[]>> =>
  ask(door, "listImports", { page: { limit: 50 } }, (answer) => {
    if (!isRecord(answer) || !Array.isArray(answer["items"])) return undefined;
    // A photo's drafts have a page of their own, one day.
    const files = (answer["items"] as unknown[]).filter(
      (one) => isRecord(one) && (one["source"] === "csv" || one["source"] === "xlsx"),
    );
    return files.flatMap((one) => readHead(one) ?? []);
  });

/** One page of a list; every item on it can be read, or none is taken. */
const readPageOf = (door: Door, importId: string, cursor: string | undefined) =>
  ask(
    door,
    "getImport",
    { importId, page: { limit: 50, ...(cursor === undefined ? {} : { cursor }) } },
    (answer) => {
      const head = readHead(answer);
      const raw = isRecord(answer) ? answer["items"] : undefined;
      if (head === undefined || !Array.isArray(raw)) return undefined;
      const items = raw.flatMap((one) => readItem(one, importId, cursor) ?? []);
      if (items.length !== raw.length) return undefined;
      return { head, items, nextCursor: maybe((answer as Raw)["nextCursor"]) };
    },
  );

/** These lists, whole, in the order asked. */
export async function openDrafts(door: Door, ids: readonly string[]): Promise<Came<Draft[]>> {
  const all = await Promise.all(ids.map((id) => openDraft(door, id)));
  const drafts: Draft[] = [];
  for (const came of all) {
    if (came.kind !== "read") return came;
    drafts.push(came.value);
  }
  return { kind: "read", value: drafts };
}

async function openDraft(door: Door, importId: string): Promise<Came<Draft>> {
  const items: DraftItem[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await readPageOf(door, importId, cursor);
    if (page.kind !== "read") return page;
    items.push(...page.value.items);
    cursor = page.value.nextCursor;
    if (cursor === undefined) return { kind: "read", value: { ...page.value.head, items } };
  }
}

/** The lists with the pages these items are on read again, and nothing else asked for. */
export async function rereadPages(
  door: Door,
  drafts: readonly Draft[],
  items: readonly DraftItem[],
): Promise<Came<Draft[]>> {
  const pages = new Map(
    items.map(({ importId, page }) => [`${importId}\n${page ?? ""}`, { importId, page }]),
  );
  const now = new Map<string, DraftItem>();
  for (const { importId, page } of pages.values()) {
    const came = await readPageOf(door, importId, page);
    if (came.kind !== "read") return came;
    // Thrown away meanwhile: what is held here is not there any more.
    if (came.value.head.status === "discarded")
      return { kind: "stopped", code: "NOT_FOUND", isUnsure: false };
    for (const one of came.value.items) now.set(one.id, one);
  }
  return {
    kind: "read",
    value: drafts.map((draft) => ({
      ...draft,
      items: draft.items.map((one) => now.get(one.id) ?? one),
    })),
  };
}

// --- What the store says of an item --------------------------------------------------------------

export type Input = Field | "tax";
const FIELD_OF: Readonly<Record<Input, string>> = {
  ...{ name: "name", price: "priceCents", size: "sizeLabel" },
  ...{ description: "description", brand: "brand", tax: "taxCategory" },
};

/**
 * What was typed over an item, as the whole item it makes; or why it cannot be saved, by field. No
 * error at all: nothing was changed.
 */
export function corrected(
  item: DraftItem,
  typed: Partial<Record<Input, string>>,
): { fields: Raw } | { errors: Partial<Record<Input, FormError>> } {
  const errors: Partial<Record<Input, FormError>> = {};
  const fields = { ...item.fields };
  for (const [field, text] of Object.entries(typed) as [Input, string][]) {
    const value = field === "price" ? cellCents(text) : field === "tax" ? text : cellText(text);
    if (field === "price" ? value === undefined : field === "tax" && value === "")
      errors[field] = field === "price" ? "errPrice" : "errTax";
    else if (field === "name" && value === "") errors.name = "errName";
    else if (field in LONGEST && String(value).length > LONGEST[field as keyof typeof LONGEST])
      errors[field] = "errLong";
    fields[FIELD_OF[field]] = value === "" ? undefined : value;
  }
  const isChanged = Object.values(FIELD_OF).some((key) => fields[key] !== item.fields[key]);
  return isChanged && Object.keys(errors).length === 0 ? { fields } : { errors };
}

export type Save =
  | { kind: "fields"; fields: Raw }
  /** Its price is right, though it looks high. */
  | { kind: "right" }
  /** It is the one on the store's list; of this brand, when the file has another. */
  | { kind: "same"; brand?: string | undefined }
  /** It is not. */
  | { kind: "new" }
  /** This word, which holds it back, is a mistake here. One word, one answer. */
  | { kind: "mistake"; word: string }
  | { kind: "leave" }
  /** Put back after it was left out. */
  | { kind: "back" };

function bodyOf({ fields }: DraftItem, save: Save): object {
  switch (save.kind) {
    case "leave":
      return { drop: true };
    case "fields":
      return { fields: save.fields };
    case "back":
      return { fields };
    case "right":
      return { fields, confirm: ["unusual_price"] };
    case "same":
      // With the brand of the one on the list, the service finds it by itself.
      return save.brand === undefined
        ? { fields, confirm: ["duplicate"] }
        : { fields: { ...fields, brand: save.brand } };
    case "new":
      return { fields, newItem: true };
    case "mistake":
      return { fields, mistakenWords: [save.word] };
  }
}

/** One answer about one item; the item as the service has it then. */
export const saveItem = (door: Door, item: DraftItem, save: Save): Promise<Came<DraftItem>> =>
  ask(
    door,
    "saveImportItem",
    {
      ...{ importId: item.importId, itemId: item.id },
      ...{ ...bodyOf(item, save), idempotencyKey: door.newKey() },
    },
    (answer) => readItem(answer, item.importId, item.page),
  );

/** Its drafts go; what was published stays on the store's list. */
export async function throwAway(door: Door, importId: string): Promise<Came<true>> {
  const came = await ask(
    door,
    "discardImport",
    { importId, idempotencyKey: door.newKey() },
    (answer) => (isRecord(answer) ? true : undefined),
  );
  // Gone already.
  return came.kind === "stopped" && came.code === "NOT_FOUND"
    ? { kind: "read", value: true }
    : came;
}

/**
 * Throws a list away only while it is as it was read: nobody, on any device, has answered, left out
 * or published any of it since. Answers whether it went.
 */
export async function throwAwayAsMade(door: Door, was: Draft): Promise<Came<boolean>> {
  const now = await openDraft(door, was.importId);
  if (now.kind !== "read") return now;
  if (JSON.stringify(now.value.items) !== JSON.stringify(was.items))
    return { kind: "read", value: false };
  return throwAway(door, was.importId);
}

// --- Publishing ----------------------------------------------------------------------------------

/**
 * Items a call publishes. A write has 10 s at the gateway, and 50 changed products take the service
 * 7 s with 40 ms to its database (its CLAUDE.md).
 */
export const PUBLISH_ITEMS = 25;

/** What an item came to: "same" changed nothing, "refused" waits for the store again. */
export type Result = "added" | "updated" | "same" | "refused";
/** A new item keeps its draft's own id, so what it came to can be told whoever saved it. */
export const landedAs = ({ id, publishedId }: Pick<DraftItem, "id" | "publishedId">): Result =>
  id === publishedId ? "added" : "same";
const RESULTS: Readonly<Record<string, Result>> = {
  ...{ created: "added", updated: "updated", unchanged: "same", refused: "refused" },
};

/**
 * Publishes these, some at a time; `onSome` is told what each came to, and which product it is now.
 * Every item is the service's to publish once, so the same items asked for twice, from here or from
 * anywhere, are on the store's list once.
 */
export async function publishItems(
  door: Door,
  items: readonly DraftItem[],
  onSome: (results: Record<string, Result>, products: Record<string, string>) => void,
): Promise<Stop | undefined> {
  const lists = new Map<string, string[]>();
  for (const { importId, id } of items) lists.set(importId, [...(lists.get(importId) ?? []), id]);
  for (const [importId, ids] of lists)
    for (let at = 0; at < ids.length; at += PUBLISH_ITEMS) {
      const itemIds = ids.slice(at, at + PUBLISH_ITEMS);
      const came = await ask(
        door,
        "publishImport",
        { importId, itemIds, idempotencyKey: door.newKey() },
        (answer) => (isRecord(answer) ? readResults(answer["results"]) : undefined),
      );
      if (came.kind !== "read") return came;
      onSome(came.value.results, came.value.products);
    }
  return undefined;
}

function readResults(raw: unknown) {
  if (!Array.isArray(raw)) return undefined;
  const results: Record<string, Result> = {};
  const products: Record<string, string> = {};
  for (const one of raw as unknown[]) {
    if (!isRecord(one)) return undefined;
    const [id, result] = [textOf(one["itemId"]), RESULTS[textOf(one["result"])]];
    if (result === undefined) return undefined;
    const publishedId = textOf(one["publishedId"]);
    results[id] = result === "same" ? landedAs({ id, publishedId }) : result;
    if (result !== "refused") products[id] = publishedId;
  }
  return { results, products };
}

/** Shows a hidden product again: every field as it is held, and only that one changed. */
export async function showAgain(door: Door, productId: string): Promise<Came<true>> {
  const held = await ask(door, "getVendorProduct", { productId }, readProduct);
  if (held.kind !== "read") return held;
  if (held.value.active) return { kind: "read", value: true };
  return ask(door, "upsertProduct", shownBody(held.value, true, door.newKey()), (answer) =>
    isRecord(answer) ? true : undefined,
  );
}
