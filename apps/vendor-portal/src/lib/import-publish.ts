/**
 * "Add many at once": saving a checked list with `bulkUpload` (D-028), whose every call lands whole
 * or not at all. New items are cut into batches, each with its key, when the store presses Publish:
 * a retry, a reload or a copy of the tab sends the same rows under the same key, and the service
 * adds them once. Before each batch the store's list is read again, so what landed from anywhere
 * else is matched, not added. Pure but for the door it is given (test/import-publish.test.ts).
 */
import { type Product, type ProductRow, path, readProduct, readProducts } from "./catalogue";
import type { Answer } from "./client";
import { toBase64 } from "./documents";
import {
  type Change,
  type Found,
  type Item,
  cellCents,
  cellText,
  isOtherBrand,
  sortItems,
} from "./import-items";

/** The way to the service, and to a later moment. */
export interface Door {
  post: (path: string, body: unknown) => Promise<Answer>;
  newKey: () => string;
  wait: (ms: number) => Promise<void>;
}

/**
 * Items a batch adds. A write has 10 s at the gateway, and each new item costs the service about two
 * trips to its database. Measured on the real services (2026-12-23) with a trip 0, 20 and 40 ms
 * longer: 50 items take 0.9, 3 and 5.2 s; 100 take 1.4, 5.4 and 9.4 s; 200 are cut off at 40 ms.
 */
export const ADD_ROWS = 50;
/**
 * Prices a batch changes: each is read first, and what is sent back must be fresh. Measured the same
 * way: at 40 ms, the ten reads take 0.6 s and the write 2.2 s.
 */
export const PRICE_ROWS = 10;
/** The most a batch's file holds: as base64, and in its JSON, under the portal Worker's cap. */
export const MAX_CSV_BYTES = 150_000;

/** New items that go together, and the key they go under. */
export interface Cut {
  key: string;
  ids: number[];
}

/** What the store pressed Publish on. */
export interface Approved {
  /** Each item with what the store saw would happen. */
  changes: { id: number; change: Change }[];
  /** The new ones among them, as they will be sent. */
  batches: Cut[];
}

export interface Progress extends Found {
  /**
   * What each item came to: "shown" is one that was hidden, "same" one the store's list had by
   * then.
   */
  saved: Record<number, "added" | "updated" | "shown" | "same">;
  refused: number[];
  brands: Record<string, string>;
  /** The batch whose answer is not known yet. */
  sent?: Batch | undefined;
}

interface Batch extends Cut {
  kind: Change["kind"];
}

/** How often one batch was tried. */
interface Turn {
  waits: number;
  tries: number;
  /** One of its tries got no answer: it may have landed. */
  isUnheard: boolean;
}

type Stop =
  | { kind: "ended" }
  /** With the service's code, or NOT_KEPT: this browser has no room to keep the list. */
  | { kind: "stopped"; code: string; /** It may have landed. */ isUnsure: boolean };

const isUnheard = (answer: Extract<Answer, { ok: false }>): boolean =>
  answer.status === 0 || answer.status >= 500;

/** The service counts calls a minute: this many waits outlast it. */
const WAITS = 8;
const WAIT_MS = 20_000;
/** An answer that never came is asked for again, soon and then a little later. */
const AGAIN_MS = [1_500, 5_000];

/** A read, which can always be asked again. */
async function read<T>(
  door: Door,
  method: string,
  body: object,
  parse: (answer: unknown) => T | undefined,
  { waits = WAITS }: { waits?: number } = {},
): Promise<{ kind: "read"; value: T } | Stop> {
  for (let waited = 0, tries = 0; ;) {
    const answer = await door.post(path(method), body);
    const value = answer.ok ? parse(answer.body) : undefined;
    if (value !== undefined) return { kind: "read", value };
    if (!answer.ok && answer.status === 401) return { kind: "ended" };
    if (!answer.ok && answer.code === "RATE_LIMITED" && waited < waits) {
      waited += 1;
      await door.wait(WAIT_MS);
      continue;
    }
    const again = AGAIN_MS[tries];
    if (answer.ok || !isUnheard(answer) || again === undefined)
      return { kind: "stopped", code: answer.ok ? "UNAVAILABLE" : answer.code, isUnsure: false };
    tries += 1;
    await door.wait(again);
  }
}

/** A page of the store's list, with when each one last changed. */
function readListed(
  answer: unknown,
): { rows: { row: ProductRow; at: unknown }[]; nextCursor: string | undefined } | undefined {
  const page = readProducts(answer);
  if (page === undefined) return undefined;
  const { items } = answer as { items: { updatedAt?: unknown }[] };
  return {
    rows: page.items.map((row, i) => ({ row, at: items[i]?.updatedAt })),
    nextCursor: page.nextCursor,
  };
}

/**
 * Everything the store sells at one location; and, each time it is asked again, what changed since.
 * The list is the newest change first, so past a page where nothing did, the rest is as it was.
 */
export function listOf(
  door: Door,
  locationId: string,
): () => Promise<{ kind: "read"; rows: ProductRow[] } | Stop> {
  const known = new Map<string, { row: ProductRow; at: unknown }>();
  let isWhole = false;
  /** Answers how many pages it took, or the stop. */
  const pass = async (): Promise<number | Stop> => {
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await read(
        door,
        "listVendorProducts",
        { locationId, page: { limit: 50, ...(cursor === undefined ? {} : { cursor }) } },
        readListed,
      );
      if (page.kind !== "read") return page;
      pages += 1;
      const { rows, nextCursor } = page.value;
      const isOld = rows.every(({ row, at }) => at !== undefined && known.get(row.id)?.at === at);
      for (const one of rows) known.set(one.row.id, one);
      if (isWhole && isOld) break;
      cursor = nextCursor;
    } while (cursor !== undefined);
    isWhole = true;
    return pages;
  };
  return async () => {
    const isFirst = !isWhole;
    let came = await pass();
    // One changed while its first pages were read went to the top, past the page it was on.
    if (isFirst && typeof came === "number" && came > 1) came = await pass();
    return typeof came === "number"
      ? { kind: "read", rows: [...known.values()].map(({ row }) => row) }
      : came;
  };
}

const csvOf = (rows: readonly (readonly string[])[]): string =>
  rows.map((cells) => cells.map((cell) => `"${cell.replaceAll('"', '""')}"`).join(",")).join("\n");
const bytesOf = (text: string): number => new TextEncoder().encode(text).length;

const ADD_COLUMNS = [
  ...["name", "description", "brand", "sizeLabel"],
  ...["category", "priceCents", "taxCategory", "inStock"],
];
/** New ones are in stock, as the add form starts them; nothing a file says about it is taken. */
const addRow = (item: Item, category: string): string[] => [
  ...[cellText(item.name), cellText(item.description), cellText(item.brand), cellText(item.size)],
  ...[category, String(cellCents(item.price) ?? ""), item.tax, "true"],
];

/**
 * Only what the service wants on every row: an empty cell of another column would clear it. Whether
 * customers see it is named only for the ones to be shown again, which go in batches of their own.
 */
const PRICE_COLUMNS = ["productId", "name", "category", "priceCents", "taxCategory", "inStock"];
const priceRow = (held: Product, cents: number): string[] => [
  ...[held.productId, held.name, held.category, String(cents), held.taxCategory],
  String(held.inStock),
];

/** New items in batches, by number and by size, each with the key it will always go under. */
export function cutBatches(items: readonly Item[], category: string, newKey: () => string): Cut[] {
  const batches: Cut[] = [];
  let size = 0;
  for (const item of items) {
    const more = bytesOf(csvOf([addRow(item, category)])) + 1;
    const last = batches.at(-1);
    if (last === undefined || last.ids.length === ADD_ROWS || size + more > MAX_CSV_BYTES - 200) {
      batches.push({ key: newKey(), ids: [item.id] });
      size = more;
    } else {
      last.ids.push(item.id);
      size += more;
    }
  }
  return batches;
}

/**
 * The key these of a batch go under: its own while it is whole. Fewer rows need another one, which
 * every copy of the list works out alike.
 */
async function keyOf(batch: Cut, ids: readonly number[]): Promise<string> {
  if (ids.length === batch.ids.length) return batch.key;
  const bytes = new TextEncoder().encode(JSON.stringify([batch.key, ids]));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes), 0, 16);
  return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function publish(
  door: Door,
  {
    locationId,
    category,
    items,
    approved,
    progress,
    keep,
  }: {
    locationId: string;
    /** What new ones are filed under: as when their batches were cut. */
    category: string;
    items: readonly Item[];
    approved: Approved;
    progress: Progress;
    /**
     * Called with every change, before a batch leaves too: written down, it outlives the page. Not
     * written down (false), nothing more is sent.
     */
    keep: (progress: Progress) => boolean;
  },
): Promise<{ kind: "done" } | Stop> {
  const itemOf = new Map(items.map((item) => [item.id, item]));
  const changeOf = new Map(approved.changes.map(({ id, change }) => [id, change]));
  let now = progress;
  const set = (change: Partial<Progress>): boolean => {
    now = { ...now, ...change };
    return keep(now);
  };
  /** What a price that landed comes to. */
  const as = (id: number): Progress["saved"][number] => {
    const change = changeOf.get(id);
    return change?.kind === "price" && change.isShown === true ? "shown" : "updated";
  };
  const land = (
    ids: readonly number[],
    as: (id: number) => Progress["saved"][number],
    isOver = true,
  ): void => {
    set({
      saved: { ...now.saved, ...Object.fromEntries(ids.map((id) => [id, as(id)])) },
      ...(isOver ? { sent: undefined } : {}),
    });
  };
  /** Before a batch leaves: a page closed on the way knows it by this. */
  const isKept = (batch: Batch): boolean => {
    if (set({ sent: batch })) return true;
    set({ sent: undefined });
    return false;
  };
  const NOT_KEPT = { kind: "stopped", code: "NOT_KEPT", isUnsure: false } as const;

  /** One call under the batch's key: landed, refused rows (by place), to be tried again, or a stop. */
  const send = async (
    key: string,
    rows: string[][],
    turn: Turn,
  ): Promise<{ kind: "landed" } | { kind: "refused"; at: number[] } | { kind: "again" } | Stop> => {
    const answer = await door.post(path("bulkUpload"), {
      locationId,
      format: "csv",
      contentBase64: toBase64(new TextEncoder().encode(csvOf(rows))),
      idempotencyKey: key,
    });
    if (answer.ok) {
      const { applied, errors } = (answer.body ?? {}) as { applied?: unknown; errors?: unknown };
      if (applied === true) return { kind: "landed" };
      const at = Array.isArray(errors)
        ? (errors as { row?: unknown }[]).flatMap(({ row }) =>
            typeof row === "number" && row >= 2 && row <= rows.length ? [row - 2] : [],
          )
        : [];
      if (applied === false)
        return at.length > 0
          ? { kind: "refused", at }
          : { kind: "stopped", code: "VALIDATION_FAILED", isUnsure: false };
    } else {
      if (answer.status === 401) return { kind: "ended" };
      // Only a batch that landed leaves its key behind.
      if (answer.code === "IDEMPOTENCY_KEY_REUSED") return { kind: "landed" };
      if (answer.code === "RATE_LIMITED" && turn.waits < WAITS) {
        turn.waits += 1;
        await door.wait(WAIT_MS);
        return { kind: "again" };
      }
      if (!isUnheard(answer))
        return { kind: "stopped", code: answer.code, isUnsure: turn.isUnheard };
    }
    turn.isUnheard = true;
    const again = AGAIN_MS[turn.tries];
    if (again === undefined) return { kind: "stopped", code: "UNAVAILABLE", isUnsure: true };
    turn.tries += 1;
    await door.wait(again);
    return { kind: "again" };
  };

  /** A batch from an earlier visit was sent, and nothing is known of it. */
  const turnOf = (batch: Batch): Turn => ({
    waits: 0,
    tries: 0,
    isUnheard: progress.sent?.key === batch.key,
  });

  /** Adds these; the ones the service will not take are named and the others go again. */
  const add = async (batch: Batch): Promise<Stop | undefined> => {
    const turn = turnOf(batch);
    if (!isKept(batch)) return NOT_KEPT;
    const all = batch.ids.flatMap((id) => itemOf.get(id) ?? []);
    const rows = [ADD_COLUMNS, ...all.map((item) => addRow(item, category))];
    for (;;) {
      const came = await send(batch.key, rows, turn);
      if (came.kind === "again") continue;
      if (came.kind === "landed") {
        land(batch.ids, () => "added");
        return undefined;
      }
      if (came.kind === "refused") {
        const no = new Set(came.at.map((i) => batch.ids[i]));
        const left = batch.ids.filter((id) => !no.has(id));
        set({
          refused: [...now.refused, ...batch.ids.filter((id) => no.has(id))],
          sent: undefined,
        });
        return left.length === 0 ? undefined : addFrom(batch.ids, left);
      }
      if (came.kind === "stopped" && !came.isUnsure) set({ sent: undefined });
      return came;
    }
  };

  /** Adds these of the batch they were cut into, under the key that goes with them. */
  const addFrom = async (ids: readonly number[], left: number[]): Promise<Stop | undefined> => {
    const cut = approved.batches.find((batch) => ids.some((id) => batch.ids.includes(id)));
    const key = cut === undefined ? door.newKey() : await keyOf(cut, left);
    return add({ kind: "add", key, ids: left });
  };

  /**
   * Changes these prices. Each item is read first, and again before every try: its tax type and its
   * stock go back with the price, and must be the store's of now, not of when the page opened. One of
   * another brand is not written to: it goes back to the store.
   */
  const price = async (batch: Batch): Promise<Stop | undefined> => {
    const turn = turnOf(batch);
    const wanted = batch.ids.flatMap((id) => {
      const change = changeOf.get(id);
      return change?.kind === "price" ? [{ id, change }] : [];
    });
    for (;;) {
      const ones = await Promise.all(
        wanted.map(async ({ id, change }) => ({
          ...{ id, change },
          // No waiting for one: the others would grow old.
          one: await read(door, "getVendorProduct", { productId: change.productId }, readProduct, {
            waits: 0,
          }),
        })),
      );
      const stops = ones.flatMap(({ one }) => (one.kind === "read" ? [] : [one]));
      if (stops.some(({ kind }) => kind === "ended")) return { kind: "ended" };
      const stop = stops.find((one) => one.kind === "stopped" && one.code !== "NOT_FOUND");
      if (stop?.kind === "stopped") {
        if (stop.code !== "RATE_LIMITED" || turn.waits >= WAITS)
          return { ...stop, isUnsure: turn.isUnheard };
        turn.waits += 1;
        await door.wait(WAIT_MS);
        continue;
      }
      const seen = ones.flatMap(({ id, change, one }) =>
        one.kind === "read" ? [{ id, change, held: one.value }] : [],
      );
      const other = seen.flatMap(({ id, held }) => {
        const { brand = "", is = "" } = itemOf.get(id) ?? {};
        return is !== held.productId && isOtherBrand(brand, held.brand ?? "")
          ? [[held.productId, held.brand ?? ""] as const]
          : [];
      });
      if (other.length > 0) set({ brands: { ...now.brands, ...Object.fromEntries(other) } });
      const mine = seen.filter(({ held }) => !other.some(([id]) => id === held.productId));
      const isDone = ({ change, held }: (typeof mine)[number]): boolean =>
        held.priceCents === change.cents && (change.isShown !== true || held.active);
      const landed = mine.filter(isDone);
      const fresh = mine.filter((one) => !isDone(one) && one.held.priceCents === one.change.was);
      if (landed.length > 0)
        land(
          landed.map(({ id }) => id),
          as,
          false,
        );
      if (fresh.length === 0) {
        set({ sent: undefined });
        return undefined;
      }
      if (!isKept(batch)) return NOT_KEPT;
      const isShown = fresh.some(({ change }) => change.isShown === true);
      const came = await send(
        batch.key,
        [
          [...PRICE_COLUMNS, ...(isShown ? ["active"] : [])],
          ...fresh.map(({ held, change }) => [
            ...priceRow(held, change.cents),
            ...(isShown ? [String(change.isShown === true || held.active)] : []),
          ]),
        ],
        turn,
      );
      if (came.kind === "again") continue;
      const ids = fresh.map(({ id }) => id);
      if (came.kind === "landed") {
        land(ids, as);
        return undefined;
      }
      if (came.kind === "refused") {
        const no = new Set(came.at.map((i) => ids[i]));
        const left = ids.filter((id) => !no.has(id));
        set({ refused: [...now.refused, ...ids.filter((id) => no.has(id))], sent: undefined });
        return left.length === 0
          ? undefined
          : price({ kind: "price", key: door.newKey(), ids: left });
      }
      if (came.kind === "stopped" && !came.isUnsure) set({ sent: undefined });
      return came;
    }
  };

  // The one that was on its way first: until it is settled, the store's list says too little.
  if (now.sent !== undefined) {
    const stop = await (now.sent.kind === "add" ? add(now.sent) : price(now.sent));
    if (stop !== undefined) return stop;
  }

  const isOver = (id: number): boolean => now.saved[id] !== undefined || now.refused.includes(id);
  const list = listOf(door, locationId);
  /** The store's list as it is now: what of ours it has got meanwhile, and what is still to do. */
  const look = async (): Promise<Map<number, Change> | Stop> => {
    const came = await list();
    if (came.kind !== "read") return came;
    const left = sortItems(items, came.rows, now).filter(
      ({ item: { id } }) => changeOf.has(id) && !isOver(id),
    );
    const same = left.filter(({ state, isTwice }) => state === "same" && isTwice !== true);
    if (same.length > 0)
      land(
        same.map(({ item }) => item.id),
        () => "same",
      );
    // Anything that is not as the store saw it stays for the store to look at again.
    return new Map(
      left.flatMap(({ item: { id }, change }) =>
        change !== undefined && isAlike(change, changeOf.get(id)) ? [[id, change]] : [],
      ),
    );
  };

  for (const { ids } of approved.batches) {
    if (ids.every(isOver)) continue;
    const todo = await look();
    if (!(todo instanceof Map)) return todo;
    const left = ids.filter((id) => todo.has(id));
    const stop = left.length === 0 ? undefined : await addFrom(ids, left);
    if (stop !== undefined) return stop;
  }
  if (approved.changes.every(({ id, change }) => change.kind === "add" || isOver(id)))
    return { kind: "done" };
  const todo = await look();
  if (!(todo instanceof Map)) return todo;
  const prices = [...todo].filter(([, { kind }]) => kind === "price");
  for (const isShown of [undefined, true])
    for (const ids of inTens(
      prices.flatMap(([id, change]) =>
        change.kind === "price" && change.isShown === isShown ? [id] : [],
      ),
    )) {
      const stop = await price({ kind: "price", key: door.newKey(), ids });
      if (stop !== undefined) return stop;
    }
  return { kind: "done" };
}

const inTens = (ids: readonly number[]): number[][] =>
  Array.from({ length: Math.ceil(ids.length / PRICE_ROWS) }, (_, i) =>
    ids.slice(i * PRICE_ROWS, (i + 1) * PRICE_ROWS),
  );

/** Whether it is still what the store saw. */
const isAlike = (a: Change, b: Change | undefined): boolean =>
  a.kind === "add" || b?.kind !== "price"
    ? a.kind === b?.kind
    : a.productId === b.productId && a.was === b.was && a.isShown === b.isShown;

/**
 * Saves while no other tab of this browser is saving for that location, or answers "busy". Another
 * browser or device is not held back, nor is one without locks: there the keys of a copied list and
 * the look at the store's list before each batch are what keep an item from being added twice.
 */
export async function saveAlone<T>(
  locks: Pick<LockManager, "request"> | undefined,
  locationId: string,
  save: () => Promise<T>,
): Promise<T | "busy"> {
  if (locks === undefined) return save();
  return locks.request(`vp-import:${locationId}`, { ifAvailable: true }, async (lock) =>
    lock === null ? ("busy" as const) : save(),
  );
}
