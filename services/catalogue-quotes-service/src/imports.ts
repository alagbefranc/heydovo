import {
  IMPORT_DAYS,
  IMPORT_DESCRIPTION_MAX,
  IMPORT_MAX_ITEMS,
  IMPORT_MAX_OPEN,
  IMPORT_PRICE_TEXT_MAX,
  IMPORT_TEXT_MAX,
} from "@heydovo/contracts";
import type { catalogueQuotesMethods } from "@heydovo/contracts";
import type { z } from "zod";

import { decodeCursor, encodeCursor, writeProduct, writeService } from "./catalogue";
import { inScope, keyedWrite, mayWrite, ownLocation, SYSTEM, vendorActor } from "./deps";
import type { Deps } from "./deps";
import { heldBy, sayMistaken } from "./held-words";
import type { Subject } from "./held-words";
import {
  against,
  asChange,
  asProduct,
  asService,
  matchOf,
  sameService,
  saysTheSame,
  stand,
  withItems,
  withNow,
  withPicks,
} from "./import-check";
import type { Against } from "./import-check";
import { cellText, priceIn } from "./import-text";
import { base64Url } from "./lib/bytes";
import { AppError } from "./lib/errors";
import { uuidv7 } from "./lib/ids";
import { refuse } from "./refuse";
import type {
  DraftFields,
  ImportItemRow,
  ImportRow,
  ItemState,
  Listing,
  ProductRow,
  Tx,
} from "./store";
import { EXPIRY_LOOK, keepFailedTry, withTryLeft } from "./tries";

/**
 * The menu import (D-221): a store's file as drafts, checked item by item, that go live only when
 * the store publishes them. For the owner, and for managers at their own locations.
 *
 * An item is listed once and only once, whoever publishes it and however often:
 * - every write is keyed (`keyedWrite`), and takes the import's row first (`for update`), so two
 *   calls for one import run one after the other;
 * - publishing also takes a lock on the location, and for services one on the store, and reads the
 *   store's list under them, so two imports of one file match each other's listings instead of
 *   adding them again;
 * - the listing and the item's `publishedId` are written in one transaction, and a new listing has
 *   the item's own id, so a second one could not be written.
 */

type M = typeof catalogueQuotesMethods;
type In<K extends keyof M> = z.output<M[K]["input"]>;
type Out<K extends keyof M> = z.input<M[K]["output"]>;
type Actor = In<"startImport">["actor"];
type Result = Out<"publishImport">["results"][number];
type Row = In<"addImportRows">["rows"][number];

const WRITERS = ["owner", "manager"] as const;
const DAY_MS = 86_400_000;
/** More services than any store has: they are read whole, to find one by its name. */
const ALL_SERVICES = 10_000;

/** Without what is not there: a draft says nothing of a field it does not name. */
const present = <T extends object>(fields: T): T =>
  Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as T;

/** The import, if it is this actor's to work on: NOT_FOUND also past its 30 days. */
async function importOf(
  deps: Deps,
  tx: Tx,
  actor: Actor,
  importId: string,
  lock: boolean,
): Promise<ImportRow> {
  const imp = await tx.menuImport(importId, lock);
  if (
    imp?.vendorId !== actor.vendorId ||
    !inScope(actor, imp.locationId) ||
    imp.expiresAt.getTime() <= deps.now()
  ) {
    throw refuse("NOT_FOUND");
  }
  return imp;
}

const isOpen = (item: ImportItemRow): boolean =>
  item.state === "needs_fix" || item.state === "ready";

/** The import's status by its items; `discarded` and the photo ones are set where they happen. */
const statusOf = (items: readonly ImportItemRow[]): ImportRow["status"] =>
  items.length === 0 ? "open" : items.some(isOpen) ? "ready" : "published";

function itemOut(imp: ImportRow, item: ImportItemRow): Out<"saveImportItem"> {
  const { id, position, pageNumber, section, kind, printedPrice, flags, state } = item;
  const { matchedProductId, publishedId } = item;
  const restrictedWords = flags.includes("restricted_word") ? item.restrictedWords : undefined;
  return present({
    ...{ itemId: id, position, pageNumber, section, kind, ...withPicks(imp, item) },
    ...{ printedPrice, flags, restrictedWords, matchedProductId, publishedId, state },
  });
}

// --- The check, over one transaction ---------------------------------------------------------------

/** What the check of one call reads, once: the store's list, and whole products as needed. */
interface Desk {
  deps: Deps;
  tx: Tx;
  on: Against;
  products: Map<string, ProductRow>;
}

async function deskOf(
  deps: Deps,
  tx: Tx,
  imp: ImportRow,
  items: readonly ImportItemRow[],
): Promise<Desk> {
  const has = (kind: ImportItemRow["kind"]) => items.some((i) => isOpen(i) && i.kind === kind);
  const listings = has("product") ? await tx.listings(imp.vendorId, imp.locationId) : [];
  const services = has("service")
    ? await tx.listServices(imp.vendorId, {}, undefined, ALL_SERVICES)
    : [];
  return { deps, tx, on: against(imp, items, listings, services), products: new Map() };
}

/** Reads the products these items are matched with, all at once. */
async function readMatched(desk: Desk, items: readonly ImportItemRow[]): Promise<void> {
  const ids = new Set(items.flatMap((item) => matchOf(desk.on, item)?.id ?? []));
  if (ids.size === 0) return;
  for (const row of await desk.tx.products([...ids])) desk.products.set(row.id, row);
}

/**
 * The same, for a call that will change them: they stay as they are read until it ends. One that
 * was moved, renamed, deleted or priced anew since the list was read is matched again, as it is now.
 */
async function holdMatched(desk: Desk, items: readonly ImportItemRow[]): Promise<void> {
  const held = new Set<string>();
  for (;;) {
    const ids = items
      .flatMap((item) => matchOf(desk.on, item)?.id ?? [])
      .filter((id) => !held.has(id));
    if (ids.length === 0) return;
    for (const id of ids) held.add(id);
    const rows = new Map((await desk.tx.products([...new Set(ids)], true)).map((r) => [r.id, r]));
    for (const [id, row] of rows) desk.products.set(id, row);
    desk.on = withNow(desk.on, new Set(ids), rows);
  }
}

async function productOf(desk: Desk, id: string): Promise<ProductRow | undefined> {
  const row = desk.products.get(id) ?? (await desk.tx.product(id));
  if (row !== undefined) desk.products.set(id, row);
  return row;
}

/** The text the listing will have: a listing that exists keeps its name, size and what is not said. */
async function subjectOf(
  desk: Desk,
  { id, fields }: ImportItemRow,
  match: Listing | undefined,
): Promise<Subject> {
  const { name, description, sizeLabel, brand } = fields;
  const held = match === undefined ? undefined : await productOf(desk, match.id);
  if (held === undefined) return { id, name, description, sizeLabel, brand };
  return {
    ...{ id, name: held.name, sizeLabel: held.sizeLabel, brand: brand ?? held.brand },
    description: description ?? held.description,
  };
}

/** The item checked again. `isFresh`: its price is weighed again; `isRead`: its words are read. */
async function checked(
  desk: Desk,
  item: ImportItemRow,
  { isFresh, isRead }: { isFresh: boolean; isRead: boolean },
): Promise<ImportItemRow> {
  const match = matchOf(desk.on, item);
  const words =
    isRead && desk.deps.restricted.words.length > 0
      ? (await heldBy(desk.deps, desk.tx, await subjectOf(desk, item, match))).held
      : item.restrictedWords;
  return stand(desk.on, item, { match, words, isFresh });
}

/**
 * Every open item checked again: another one's name or a publish can change how it stands. `fresh`
 * were added or saved just now. `isColumn`: rows were added, so every price is weighed again.
 */
async function checkedAll(
  desk: Desk,
  items: readonly ImportItemRow[],
  fresh: ReadonlySet<string>,
  isColumn = false,
): Promise<ImportItemRow[]> {
  const all: ImportItemRow[] = [];
  for (const item of items) {
    const isRead = fresh.has(item.id);
    const isFresh = isRead || isColumn;
    all.push(isOpen(item) ? await checked(desk, item, { isFresh, isRead }) : item);
  }
  return all;
}

/** Writes back the items that changed, in one statement, and the import's status. */
async function keep(
  tx: Tx,
  imp: ImportRow,
  before: readonly ImportItemRow[],
  after: readonly ImportItemRow[],
): Promise<ImportRow["status"]> {
  const held = new Map(before.map((i) => [i.id, JSON.stringify(i)]));
  const changed = after.filter((i) => held.has(i.id) && held.get(i.id) !== JSON.stringify(i));
  if (changed.length > 0) await tx.saveImportItems(changed);
  const status = statusOf(after);
  if (status !== imp.status) await tx.setImportStatus(imp.id, status);
  return status;
}

// --- Drafts ----------------------------------------------------------------------------------------

export async function startImport(
  deps: Deps,
  input: In<"startImport">,
  correlationId: string,
): Promise<Out<"startImport">> {
  const { actor, locationId, source, fileHash, defaults } = input;
  mayWrite(actor, WRITERS);
  // Named in the contract, built later (D-221 item 10).
  if (source === "pdf" || source === "square") throw refuse("VALIDATION_FAILED");
  return keyedWrite(deps, {
    actor: vendorActor(actor),
    method: "startImport",
    input,
    prepare: () => ownLocation(deps, actor, locationId, correlationId),
    work: async (tx) => {
      // One start at a time for a store: the count, and the file already open, are read under it.
      await tx.lockKey("imports", actor.vendorId);
      const now = new Date(deps.now());
      // A dropped item saved again can bring back one more than the ten.
      const open = await tx.listImports(actor.vendorId, now, 10 * IMPORT_MAX_OPEN);
      const same = open.find(
        (i) => fileHash !== undefined && i.fileHash === fileHash && i.locationId === locationId,
      );
      if (same !== undefined) return { importId: same.id, status: same.status };
      if (open.length >= IMPORT_MAX_OPEN) throw refuse("CONFLICT");
      const id = uuidv7(deps.now());
      await tx.insertImport({
        ...{ id, vendorId: actor.vendorId, locationId, source, status: "open", fileHash },
        ...{ defaultKind: defaults?.kind ?? "product", defaultCategory: defaults?.category },
        ...{ defaultTaxCategory: defaults?.taxCategory, createdAt: now },
        expiresAt: new Date(deps.now() + IMPORT_DAYS * DAY_MS),
      });
      return { importId: id, status: "open" as const };
    },
  });
}

/** Cut to what a draft keeps, never through the middle of a character; blank says nothing. */
function clip(text: string, max: number): string | undefined {
  const cut = text.length <= max ? text : text.slice(0, max).replace(/\p{Cs}$/u, "");
  return cut.trim() === "" ? undefined : cut.trim();
}
const textOf = (cell: string | undefined, max = IMPORT_TEXT_MAX): string | undefined =>
  clip(cellText(cell ?? ""), max);

const ONLY_PRODUCTS = [
  "brand",
  "sizeLabel",
  "unit",
  "taxCategory",
  "inStock",
  "stockQty",
] as const satisfies readonly (keyof DraftFields)[];

/** A row of the file as an item. Its price is read from the whole cell, before it is cut. */
function itemOf(
  imp: ImportRow,
  row: Row,
  { id, position }: { id: string; position: number },
): ImportItemRow {
  const kind = row.kind ?? imp.defaultKind;
  const price = priceIn(row.printedPrice ?? "");
  const fields: DraftFields = present({
    name: textOf(row.name),
    description: textOf(row.description, IMPORT_DESCRIPTION_MAX),
    category: row.category,
    priceCents: "cents" in price ? price.cents : undefined,
    ...{ brand: textOf(row.brand), sizeLabel: textOf(row.sizeLabel), unit: textOf(row.unit) },
    ...{ taxCategory: row.taxCategory, inStock: row.inStock, stockQty: row.stockQty },
  });
  if (kind === "service" && ONLY_PRODUCTS.some((k) => fields[k] !== undefined)) {
    throw refuse("VALIDATION_FAILED");
  }
  return {
    ...{ id, importId: imp.id, vendorId: imp.vendorId, position, kind, fields },
    ...{ pageNumber: undefined, section: textOf(row.section), state: "needs_fix" },
    printedPrice: clip(
      row.printedPrice?.replace(/\p{Cs}/gu, "\ufffd") ?? "",
      IMPORT_PRICE_TEXT_MAX,
    ),
    flags: "flag" in price ? [price.flag] : [],
    ...{ restrictedWords: [], confirmed: [], isNew: false },
    ...{ matchedProductId: undefined, publishedId: undefined },
  };
}

export async function addImportRows(
  deps: Deps,
  input: In<"addImportRows">,
): Promise<Out<"addImportRows">> {
  const { actor, importId, rows } = input;
  mayWrite(actor, WRITERS);
  return keyedWrite(deps, {
    actor: vendorActor(actor),
    method: "addImportRows",
    input,
    work: async (tx) => {
      const imp = await importOf(deps, tx, actor, importId, true);
      if (
        (imp.source !== "csv" && imp.source !== "xlsx") ||
        imp.status === "published" ||
        imp.status === "discarded"
      ) {
        throw refuse("INVALID_TRANSITION");
      }
      const held = await tx.importItems(importId);
      if (held.length + rows.length > IMPORT_MAX_ITEMS) throw refuse("CONFLICT");
      const added = rows.map((row, i) =>
        itemOf(imp, row, { id: uuidv7(deps.now()), position: held.length + i + 1 }),
      );
      const desk = await deskOf(deps, tx, imp, [...held, ...added]);
      if (deps.restricted.words.length > 0) await readMatched(desk, added);
      const fresh = new Set(added.map((i) => i.id));
      const all = await checkedAll(desk, [...held, ...added], fresh, true);
      await tx.insertImportItems(all.slice(held.length));
      return { importId, accepted: rows.length, status: await keep(tx, imp, held, all) };
    },
  });
}

/** What the store said of an item, cleaned as a file's cells are. */
function saidOf(imp: ImportRow, held: ImportItemRow, fields: DraftFields): DraftFields {
  const said = present({
    ...fields,
    ...{ name: textOf(fields.name), brand: textOf(fields.brand), unit: textOf(fields.unit) },
    description: textOf(fields.description, IMPORT_DESCRIPTION_MAX),
    sizeLabel: textOf(fields.sizeLabel),
  });
  // The page shows the import's own picks and sends the whole item back. One it only showed stays
  // the import's, whatever the item is matched with now: another device may have found its listing
  // since the page was read, and a pick must never reach one that exists (D-221 item 9). So a store
  // that wants just that on a listing says it on the product's own page.
  const isPick = (field: "category" | "taxCategory", pick: string | undefined) =>
    held.fields[field] === undefined && said[field] === pick;
  const { category, taxCategory, ...rest } = said;
  return present({
    ...rest,
    category: isPick("category", imp.defaultCategory) ? undefined : category,
    taxCategory: isPick("taxCategory", imp.defaultTaxCategory) ? undefined : taxCategory,
  });
}

export async function saveImportItem(
  deps: Deps,
  input: In<"saveImportItem">,
): Promise<Out<"saveImportItem">> {
  const { actor, importId, itemId, confirm = [] } = input;
  mayWrite(actor, WRITERS);
  return keyedWrite(deps, {
    actor: vendorActor(actor),
    method: "saveImportItem",
    input,
    work: async (tx) => {
      const imp = await importOf(deps, tx, actor, importId, true);
      const before = await tx.importItems(importId);
      const held = before.find((i) => i.id === itemId);
      if (held === undefined) throw refuse("NOT_FOUND");
      if (held.state === "published") throw refuse("INVALID_TRANSITION");
      const replace = (item: ImportItemRow) => before.map((i) => (i.id === itemId ? item : i));
      const finish = async (desk: Desk, items: readonly ImportItemRow[]) => {
        desk.on = withItems(desk.on, items);
        const all = await checkedAll(desk, items, new Set([itemId]));
        await keep(tx, imp, before, all);
        return itemOut(imp, all.find((i) => i.id === itemId) ?? held);
      };
      if (input.fields === undefined) {
        const items = replace({ ...held, state: "dropped" });
        return finish(await deskOf(deps, tx, imp, items), items);
      }

      const { kind, ...given } = input.fields;
      const fields = saidOf(imp, held, given);
      const isAs = (...names: (keyof DraftFields)[]) =>
        kind === held.kind && names.every((k) => fields[k] === held.fields[k]);
      let item: ImportItemRow = {
        ...held,
        ...{ kind, fields, state: "needs_fix" },
        // "This is right" is of a name and a price, and which item it is of its size and brand too;
        // "a new item" of a name and a size.
        confirmed: held.confirmed.filter(
          (flag) =>
            isAs("name", "priceCents") && (flag !== "duplicate" || isAs("sizeLabel", "brand")),
        ),
        isNew: held.isNew && isAs("name", "sizeLabel"),
      };
      const desk = await deskOf(deps, tx, imp, replace(item));
      // An answer is kept only when there is something to answer, never ahead of it.
      if (input.newItem === true && matchOf(desk.on, item) !== undefined) {
        item = { ...item, isNew: true };
      }
      const match = matchOf(desk.on, item);
      const subject = await subjectOf(desk, item, match);
      const found = await heldBy(deps, tx, subject);
      const words = await sayMistaken(deps, tx, actor, subject, found, input.mistakenWords);
      item = stand(desk.on, item, { match, words, isFresh: true });
      const said = confirm.filter((flag) => item.flags.includes(flag));
      return finish(desk, replace({ ...item, confirmed: [...item.confirmed, ...said] }));
    },
  });
}

export async function discardImport(
  deps: Deps,
  input: In<"discardImport">,
): Promise<Out<"discardImport">> {
  const { actor, importId } = input;
  mayWrite(actor, WRITERS);
  return keyedWrite(deps, {
    actor: vendorActor(actor),
    method: "discardImport",
    input,
    work: async (tx) => {
      await importOf(deps, tx, actor, importId, true);
      await tx.deleteImportItems(importId);
      await tx.setImportStatus(importId, "discarded");
      return { importId, status: "discarded" as const };
    },
  });
}

// --- Publishing ------------------------------------------------------------------------------------

interface Listed {
  result: "created" | "updated" | "unchanged";
  publishedId: string;
}

/** Lists one ready item, or writes its changes on the store's product; what it became. */
async function list(
  desk: Desk,
  item: ImportItemRow,
  call: { actor: Actor; correlationId: string; eventKey: string },
): Promise<Listed> {
  const { deps, tx, on } = desk;
  const { actor, correlationId, eventKey } = call;
  if (item.kind === "service") {
    const same = sameService(on, item);
    if (same !== undefined) return { result: "unchanged", publishedId: same.id };
    const fields = asService(on.imp, item);
    if (fields === undefined) throw refuse("VALIDATION_FAILED");
    const { serviceId } = await writeService(deps, tx, actor, fields, item.id);
    return { result: "created", publishedId: serviceId };
  }
  const held =
    item.matchedProductId === undefined ? undefined : await productOf(desk, item.matchedProductId);
  if (held === undefined) {
    const fields = asProduct(on.imp, item);
    if (fields === undefined) throw refuse("VALIDATION_FAILED");
    const options = { newId: item.id };
    const out = await writeProduct(deps, tx, actor, fields, correlationId, eventKey, options);
    return { result: "created", publishedId: out.productId };
  }
  if (saysTheSame(held, item)) return { result: "unchanged", publishedId: held.id };
  const change = asChange(held, item);
  if (change === undefined) throw refuse("VALIDATION_FAILED");
  const options = { named: change.named, from: item.id };
  await writeProduct(deps, tx, actor, change.fields, correlationId, eventKey, options);
  return { result: "updated", publishedId: held.id };
}

/** Why the shared write refused a listing, as a result of its item; anything else is thrown. */
function reasonOf(error: unknown): "sale_price" | "flagged" | "incomplete" {
  if (error instanceof AppError) {
    if (error.code === "RESTRICTED_ITEM") return "flagged";
    if (error.code === "VALIDATION_FAILED") {
      const { field } = (error.details ?? {}) as { field?: string };
      if (field === "priceCents") return "sale_price";
      if (field === undefined) return "incomplete";
    }
  }
  throw error;
}

export async function publishImport(
  deps: Deps,
  input: In<"publishImport">,
  correlationId: string,
): Promise<Out<"publishImport">> {
  const { actor, importId, itemIds, idempotencyKey } = input;
  mayWrite(actor, WRITERS);
  return keyedWrite(deps, {
    actor: vendorActor(actor),
    method: "publishImport",
    input,
    work: async (tx) => {
      const imp = await importOf(deps, tx, actor, importId, true);
      if (imp.status === "discarded") throw refuse("INVALID_TRANSITION");
      const before = await tx.importItems(importId);
      const items = new Map(before.map((i) => [i.id, i]));
      const asked = itemIds.flatMap((id) => items.get(id) ?? []).filter(isOpen);
      // Two imports, or two devices, publishing at one location: the second reads the first's list.
      // Services are the whole store's, so theirs is one lock for all its locations, always second.
      await tx.lockKey("listings", imp.locationId);
      if (asked.some((i) => i.kind === "service")) await tx.lockKey("listings", imp.vendorId);
      const desk = await deskOf(deps, tx, imp, before);
      await holdMatched(desk, asked);

      const publish = async (itemId: string): Promise<Result> => {
        const held = items.get(itemId);
        if (held === undefined) return { itemId, result: "refused", reason: "not_found" };
        if (held.publishedId !== undefined) {
          return { itemId, result: "unchanged", publishedId: held.publishedId };
        }
        if (held.state === "dropped") return { itemId, result: "refused", reason: "dropped" };
        const item = await checked(desk, held, { isFresh: false, isRead: true });
        items.set(itemId, item);
        if (item.flags.length > 0) return { itemId, result: "refused", reason: "flagged" };
        if (item.state !== "ready") return { itemId, result: "refused", reason: "incomplete" };
        let listed: Listed;
        try {
          const eventKey = `${idempotencyKey}:${itemId}`;
          listed = await list(desk, item, { actor, correlationId, eventKey });
        } catch (error) {
          return { itemId, result: "refused", reason: reasonOf(error) };
        }
        items.set(itemId, { ...item, state: "published", publishedId: listed.publishedId });
        desk.on.taken.add(listed.publishedId);
        return { itemId, ...listed };
      };

      const results: Result[] = [];
      for (const itemId of itemIds) results.push(await publish(itemId));
      const after = await checkedAll(desk, [...items.values()], new Set());
      return { importId, status: await keep(tx, imp, before, after), results };
    },
  });
}

// --- The store's pages -----------------------------------------------------------------------------

function summary(
  imp: ImportRow,
  counts: readonly { importId: string; state: ItemState; items: number }[],
) {
  const count = (state: ItemState) =>
    counts.find((c) => c.importId === imp.id && c.state === state)?.items ?? 0;
  return {
    ...{ importId: imp.id, locationId: imp.locationId, source: imp.source, status: imp.status },
    counts: {
      ...{ needsFix: count("needs_fix"), ready: count("ready") },
      ...{ published: count("published"), dropped: count("dropped") },
    },
    ...{ createdAt: imp.createdAt.toISOString(), expiresAt: imp.expiresAt.toISOString() },
  };
}

const positionCursor = (position: number): string =>
  base64Url(new TextEncoder().encode(`item|${position}`));
function positionOf(cursor: string | undefined): number {
  if (cursor === undefined) return 0;
  let text: string;
  try {
    text = atob(cursor.replaceAll("-", "+").replaceAll("_", "/"));
  } catch {
    throw refuse("VALIDATION_FAILED");
  }
  const position = /^item\|(\d{1,3})$/.exec(text)?.[1];
  if (position === undefined) throw refuse("VALIDATION_FAILED");
  return Number(position);
}

export async function getImport(deps: Deps, input: In<"getImport">): Promise<Out<"getImport">> {
  const { actor, importId, state, page } = input;
  mayWrite(actor, WRITERS);
  const after = positionOf(page.cursor);
  return deps.store.tx(vendorActor(actor), async (tx) => {
    const imp = await importOf(deps, tx, actor, importId, false);
    const counts = await tx.countImportItems([importId]);
    const rows = await tx.pageImportItems(importId, state, after, page.limit + 1);
    const items = rows.slice(0, page.limit);
    const last = items.at(-1);
    return {
      ...summary(imp, counts),
      // The photos: none until reading them is built (D-221).
      pages: [],
      items: items.map((item) => itemOut(imp, item)),
      ...(rows.length > page.limit && last !== undefined
        ? { nextCursor: positionCursor(last.position) }
        : {}),
    };
  });
}

export async function listImports(
  deps: Deps,
  input: In<"listImports">,
): Promise<Out<"listImports">> {
  const { actor, page } = input;
  mayWrite(actor, WRITERS);
  const from = decodeCursor(page.cursor);
  return deps.store.tx(vendorActor(actor), async (tx) => {
    const rows = await tx.listImports(actor.vendorId, new Date(deps.now()), page.limit + 1, {
      // An owner sees every location of its store (`inScope`).
      locationIds: actor.role === "owner" ? undefined : actor.locationIds,
      after: from === undefined ? undefined : { createdAt: from.updatedAt, id: from.id },
    });
    const items = rows.slice(0, page.limit);
    const counts = items.length === 0 ? [] : await tx.countImportItems(items.map((i) => i.id));
    const last = items.at(-1);
    return {
      items: items.map((imp) => summary(imp, counts)),
      ...(rows.length > page.limit && last !== undefined
        ? { nextCursor: encodeCursor({ updatedAt: last.createdAt, id: last.id }) }
        : {}),
    };
  });
}

// --- Clean-up --------------------------------------------------------------------------------------

/** Imports read at once, and tried in one run. */
const EXPIRY_BATCH = 50;
const EXPIRY_MAX = 500;

/**
 * Deletes the imports past their 30 days, with their items, each in its own transaction: one that
 * fails is named in an error and passed over, for the others and for this run, and is tried once an
 * hour (src/tries.ts).
 */
export async function expireImports(deps: Deps, correlationId: string): Promise<number> {
  const log = deps.logger(correlationId);
  const now = new Date(deps.now());
  let deleted = 0;
  let after: { expiresAt: Date; id: string } | undefined;
  for (let tried = 0, looked = 0; tried < EXPIRY_MAX && looked < EXPIRY_LOOK;) {
    const past = await deps.store.tx(SYSTEM, (tx) => tx.expiredImports(now, after, EXPIRY_BATCH));
    const due = await withTryLeft(
      deps,
      "jobExpireImport",
      past.map((i) => i.id),
    );
    for (const id of due) {
      try {
        await deps.store.tx(SYSTEM, (tx) => tx.deleteImport(id), "write");
        deleted += 1;
      } catch (error) {
        const errorType = error instanceof Error ? error.name : typeof error;
        log.error("import_not_deleted", { importId: id, errorType });
        await keepFailedTry(deps, "jobExpireImport", id);
      }
    }
    tried += due.length;
    looked += past.length;
    after = past.at(-1);
    if (past.length < EXPIRY_BATCH) break;
  }
  if (deleted > 0) log.info("imports_expired", { deleted });
  return deleted;
}
