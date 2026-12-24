import { catalogueQuotesMethods } from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import type { ProductRow } from "../src/lib/catalogue";
import { listOf } from "../src/lib/import-door";
import {
  DRAFT_FIELDS,
  type Draft,
  type DraftItem,
  PUBLISH_ITEMS,
  type Save,
  corrected,
  openDrafts,
  publishItems,
  rereadPages,
  saveItem,
  showAgain,
  throwAway,
  throwAwayAsMade,
  unfinished,
} from "../src/lib/import-draft";
import type { FileItem } from "../src/lib/import-items";
import { sendList } from "../src/lib/import-send";
import {
  type Said,
  type Sorted,
  isJustHigh,
  sortItems,
  unreadBrands,
} from "../src/lib/import-sort";
import { AT, type Held, LOST, type Service, idOf, no, service } from "./fake-catalogue";

/**
 * A list of drafts as the page reads it back, how each item stands, and what is done with it,
 * against the service's own code (fake-catalogue.ts): the page and the service agree here or fail.
 */

const NONE: Said = { shown: new Set(), others: new Set(), refused: new Set(), brands: new Map() };
const item = (change: Partial<FileItem> = {}): FileItem => ({
  ...{ row: 2, name: "Rice", size: "", brand: "", description: "" },
  ...{ cents: 1299, said: "12.99", was: "" },
  ...change,
});
const must = <T>(value: T | undefined): T => {
  if (value === undefined) throw new Error("missing");
  return value;
};

/** The file sent, and read back as another device would. */
async function drafted(
  s: Service,
  items: FileItem[],
  tax = "grocery",
): Promise<{ ids: string[]; read: () => Promise<Draft[]>; list: () => Promise<ProductRow[]> }> {
  const sent = await sendList(s.door, {
    ...{ locationId: AT, source: "csv", category: "groceries", tax },
    items: items.map((one, i) => ({ ...one, row: i + 2 })),
  });
  const ids = sent.kind === "read" ? sent.value : [];
  const list = listOf(s.door, AT);
  return {
    ids,
    read: async () => {
      const came = await openDrafts(s.door, ids);
      if (came.kind !== "read") throw new Error(came.kind === "stopped" ? came.code : "ended");
      return came.value;
    },
    list: async () => {
      const came = await list();
      return came.kind === "read" ? came.value : [];
    },
  };
}
/** How the items stand on the check. */
async function sorted(
  s: Service,
  items: FileItem[],
  said: Partial<Said> = {},
  tax = "grocery",
): Promise<Sorted[]> {
  const d = await drafted(s, items, tax);
  return sortItems(
    (await d.read()).flatMap((one) => one.items),
    await d.list(),
    { ...NONE, ...said },
  );
}
const only = (all: Sorted[]): Sorted => must(all[0]);
const kinds = (one: Sorted): string[] => one.problems.map(({ kind }) => kind);
const store = (rows: Partial<Held>[] = [], options = {}) => service(rows, options);
/** Saves an item and answers it as it came back. */
const save = async (s: Service, one: DraftItem, what: Save): Promise<DraftItem> => {
  const came = await saveItem(s.door, one, what);
  if (came.kind !== "read") throw new Error(came.kind === "stopped" ? came.code : "ended");
  return came.value;
};
const BEER = { words: ["beer", "gin"], safe: ["root beer"] };

describe("reading a list back", () => {
  it("knows every field a save has to send again, and no other", () => {
    const { fields } = catalogueQuotesMethods.saveImportItem.input.shape;
    expect([...DRAFT_FIELDS].sort()).toEqual(Object.keys(fields.unwrap().shape).sort());
  });

  it("is whole, in the file's order, whoever reads it", async () => {
    const s = await store();
    const d = await drafted(
      s,
      Array.from({ length: 120 }, (_, i) => item({ name: `Item ${String(i)}` })),
    );
    s.actor = s.actorOf({ role: "manager" });
    const [draft] = await d.read();
    expect(draft).toMatchObject({ locationId: AT, status: "ready" });
    expect(draft?.items.map(({ name }) => name)).toEqual(
      Array.from({ length: 120 }, (_, i) => `Item ${String(i)}`),
    );
  });

  it("says what is not finished, and forgets what is", async () => {
    const s = await store();
    const one = await drafted(s, [item(), item({ name: "Yam", cents: undefined, said: "" })]);
    const two = await drafted(s, [item({ name: "Oil" })]);
    const list = async () => {
      const came = await unfinished(s.door);
      return came.kind === "read" ? came.value : [];
    };
    expect(await list()).toMatchObject([
      { importId: two.ids[0], ready: 1, needs: 0 },
      { importId: one.ids[0], ready: 1, needs: 1, saved: 0, locationId: AT },
    ]);
    expect(await throwAway(s.door, must(two.ids[0]))).toEqual({ kind: "read", value: true });
    // Pressed twice, or thrown away on another device already.
    expect((await throwAway(s.door, must(two.ids[0]))).kind).toBe("read");
    expect((await list()).map(({ importId }) => importId)).toEqual(one.ids);
    expect((await two.read())[0]).toMatchObject({ status: "discarded", items: [] });
    expect(s.rows).toHaveLength(0);
  });

  it("throws away a list that is as it was made, and none that anybody has touched", async () => {
    const s = await store();
    const file = [item(), item({ name: "Yam", cents: undefined, said: "" })];
    const isGone = async (d: { read: () => Promise<Draft[]> }) =>
      (await d.read())[0]?.status === "discarded";
    const made = async (n: string) => {
      const d = await drafted(
        s,
        file.map((one) => ({ ...one, name: `${one.name} ${n}` })),
      );
      return { ...d, was: must((await d.read())[0]) };
    };

    const plain = await made("plain");
    expect(await throwAwayAsMade(s.door, plain.was)).toEqual({ kind: "read", value: true });
    expect(await isGone(plain)).toBe(true);

    // Answered, left out or published in part, on any device.
    const priced = await made("priced");
    await save(s, must(priced.was.items[1]), {
      kind: "fields",
      fields: { ...must(priced.was.items[1]).fields, priceCents: 425 },
    });
    const left = await made("left");
    await save(s, must(left.was.items[0]), { kind: "leave" });
    const begun = await made("begun");
    await publishItems(s.door, [must(begun.was.items[0])], () => undefined);
    for (const one of [priced, left, begun]) {
      expect(await throwAwayAsMade(s.door, one.was)).toEqual({ kind: "read", value: false });
      expect(await isGone(one)).toBe(false);
    }

    // Not told how it stands: it stays.
    const unheard = await made("unheard");
    s.odd = (method) => (method === "getImport" ? LOST : undefined);
    expect((await throwAwayAsMade(s.door, unheard.was)).kind).toBe("stopped");
    s.odd = () => undefined;
    expect(await isGone(unheard)).toBe(false);
  });

  it("says when one is not there: another store's, or past its month", async () => {
    const s = await store();
    const d = await drafted(s, [item()]);
    s.advance(31 * 24 * 60 * 60 * 1000);
    expect(await openDrafts(s.door, d.ids)).toMatchObject({ kind: "stopped", code: "NOT_FOUND" });
  });
});

describe("how an item stands", () => {
  it("is new, with the price as it will be saved", async () => {
    const one = only(await sorted(await store(), [item({ size: "10 lb" })]));
    expect(one).toMatchObject({ state: "ready", change: { kind: "add" }, problems: [] });
    expect(one.item).toMatchObject({ name: "Rice", size: "10 lb", cents: 1299, tax: "grocery" });
  });

  it("asks for a name, a price or a tax type, with what the file said", async () => {
    const all = await sorted(
      await store(),
      [
        item({ name: "" }),
        item({ name: "Yam", cents: undefined, said: "market price" }),
        item({ name: "Oil", cents: undefined, said: "" }),
        item({ name: "", cents: undefined, said: "2 for $5" }),
      ],
      {},
    );
    expect(all.map(kinds)).toEqual([["name"], ["price"], ["price"], ["name", "price"]]);
    expect(all.map(({ item: { said } }) => said).slice(1)).toEqual([
      "market price",
      "",
      "2 for $5",
    ]);
  });

  it("says which text is too long", async () => {
    const all = await sorted(await store(), [
      item({ name: "a".repeat(121) }),
      item({ name: "Yam", size: "b".repeat(41), brand: "c".repeat(81) }),
      item({ name: "Oil", description: "d".repeat(5_000) }),
    ]);
    expect(all.map(kinds)).toEqual([["nameLong"], ["size", "brand"], ["description"]]);
  });

  it("asks about a price that looks high, and not once the store said it is right", async () => {
    const s = await store([{ name: "Oil", priceCents: 500 }]);
    const all = await sorted(s, [
      item({ name: "Television", cents: 49_900, said: "499.00" }),
      item({ name: "Oil", cents: 50_000, said: "500.00" }),
      item({ name: "Yam" }),
    ]);
    expect(all.map((one) => one.problems)).toEqual([
      [{ kind: "unusual", was: undefined }],
      [{ kind: "unusual", was: 500 }],
      [],
    ]);
    const right = await save(s, only(all).item, { kind: "right" });
    expect(right).toMatchObject({ state: "ready", cents: 49_900 });
  });

  it("knows the ones that only look high, which can be called right together", async () => {
    const all = await sorted(
      await store([
        { name: "Oil", priceCents: 500 },
        { name: "Drill", priceCents: 24_990 },
      ]),
      [
        item({ name: "Television", cents: 49_900, said: "499.00" }),
        item({ name: "Oil", cents: 50_000, said: "500.00" }),
        // Far below what the store asks for it: a word about high prices says nothing of it.
        item({ name: "Drill", cents: 200, said: "2.00" }),
        item({ name: "Yam" }),
      ],
    );
    expect(all.map(kinds)).toEqual([["unusual"], ["unusual"], ["unusual"], []]);
    expect(all.map(isJustHigh)).toEqual([true, true, false, false]);
  });

  it("asks about one that is in the list twice, with the other's price", async () => {
    const s = await store();
    const all = await sorted(s, [item(), item({ cents: 1400 })]);
    expect(all.map((one) => one.problems)).toEqual([
      [{ kind: "twice", cents: 1400 }],
      [{ kind: "twice", cents: 1299 }],
    ]);
    // Leaving one out settles the other.
    const d = await drafted(s, [item(), item({ cents: 1400 })]);
    await save(s, must((await d.read())[0]?.items[0]), { kind: "leave" });
    const now = sortItems(must((await d.read())[0]).items, [], NONE);
    expect(now.map(({ state }) => state)).toEqual(["out", "ready"]);
  });

  it("changes only the price of one the store has", async () => {
    const s = await store([{ name: "Rice", priceCents: 1099 }]);
    expect(only(await sorted(s, [item()]))).toMatchObject({
      state: "ready",
      change: { kind: "price", was: 1099, cents: 1299 },
      held: { priceCents: 1099 },
    });
  });

  it("does not put a price under the item's sale price", async () => {
    const s = await store([{ name: "Rice", priceCents: 1999, salePriceCents: 1299 }]);
    expect(only(await sorted(s, [item()])).problems).toEqual([{ kind: "sale", cents: 1299 }]);
    expect(only(await sorted(s, [item({ cents: 1300 })])).state).toBe("ready");
  });

  it("leaves a hidden one hidden, and shows it again on the store's word", async () => {
    const s = await store([{ name: "Rice", priceCents: 1299, active: false }]);
    const d = await drafted(s, [item()]);
    const items = must((await d.read())[0]).items;
    const list = await d.list();
    expect(only(sortItems(items, list, NONE))).toMatchObject({
      ...{ state: "same", held: { active: false } },
    });
    const shown = new Set(items.map(({ id }) => id));
    expect(only(sortItems(items, list, { ...NONE, shown }))).toMatchObject({
      state: "ready",
      change: { kind: "price", was: 1299, cents: 1299, isShown: true },
    });
  });

  it("asks which it is when the store has it twice, or the file has it in two brands", async () => {
    const twice = await store([{ name: "Rice" }, { name: "Rice", priceCents: 1499 }]);
    const one = only(await sorted(twice, [item({ cents: 1600 })]));
    expect(one).toMatchObject({ problems: [{ kind: "which", isMany: true }] });

    const s = await store([{ name: "Rice", priceCents: 1499 }]);
    const d = await drafted(s, [
      item({ brand: "Tilda", cents: 1599 }),
      item({ brand: "Royal", cents: 1699 }),
    ]);
    const look = async (): Promise<Sorted[]> =>
      sortItems(must((await d.read())[0]).items, await d.list(), NONE);
    const [tilda, royal] = await look();
    expect(tilda?.problems).toEqual([{ kind: "which", cents: 1499, isMany: false }]);
    expect(royal?.problems).toEqual([{ kind: "which", cents: 1499, isMany: false }]);
    // One answer is enough for both: the other cannot be that one too.
    await save(s, must(tilda).item, { kind: "same" });
    expect((await look()).map(({ change }) => change?.kind)).toEqual(["price", "add"]);
    await save(s, must((await look())[0]).item, { kind: "new" });
    expect((await look()).map((x) => [x.state, x.change?.kind])).toEqual([
      ["ready", "add"],
      ["needs", undefined],
    ]);
  });

  it("asks about another brand the store has, once that one's brand is known", async () => {
    const s = await store([{ name: "Rice", priceCents: 1499, brand: "Tilda" }]);
    const d = await drafted(s, [item({ brand: "Zebra" })]);
    const items = must((await d.read())[0]).items;
    const list = await d.list();
    const [id = ""] = unreadBrands(items, list, NONE);
    expect(id).toBe(s.row("Rice")?.id);
    // Until then it waits: nothing is taken for another one unasked.
    expect(only(sortItems(items, list, NONE)).state).toBe("needs");
    const brands = new Map([[id, "Tilda"]]);
    expect(unreadBrands(items, list, { ...NONE, brands })).toEqual([]);
    const asked = only(sortItems(items, list, { ...NONE, brands }));
    expect(asked.problems).toEqual([{ kind: "which", cents: 1499, isMany: false, brand: "Tilda" }]);
    // Another one: it is added beside it.
    const others = new Set([asked.item.id]);
    expect(only(sortItems(items, list, { ...NONE, brands, others })).change?.kind).toBe("add");
    // The same one: it takes the brand of the one on the list, and only its price changes.
    const same = await save(s, asked.item, { kind: "same", brand: "Tilda" });
    expect(only(sortItems([same], list, { ...NONE, brands })).change).toMatchObject({
      ...{ kind: "price", was: 1499, cents: 1299 },
    });
  });

  it("asks about one the store has with a size where the file has none, or the other way", async () => {
    const s = await store([{ name: "Rice", sizeLabel: "10 lb" }, { name: "Oil" }]);
    const d = await drafted(s, [item(), item({ name: "Oil", size: "1 L" })]);
    const items = must((await d.read())[0]).items;
    const list = await d.list();
    expect(sortItems(items, list, NONE).map((one) => one.problems)).toEqual([
      [{ kind: "alike", size: "10 lb" }],
      [{ kind: "alike", size: undefined }],
    ]);
    const others = new Set(items.map(({ id }) => id));
    expect(sortItems(items, list, { ...NONE, others }).map(({ state }) => state)).toEqual([
      ...["ready", "ready"],
    ]);
    // Two sizes of one item in the file are two items, on the list or not yet.
    const both = await sorted(await store(), [item(), item({ size: "10 lb" })]);
    expect(both.map(({ state }) => state)).toEqual(["ready", "ready"]);
  });

  it("asks about one the service did not take, until it is changed", async () => {
    const s = await store();
    const d = await drafted(s, [item()]);
    const items = must((await d.read())[0]).items;
    const refused = new Set(items.map(({ id }) => id));
    expect(only(sortItems(items, [], { ...NONE, refused })).problems).toEqual([
      { kind: "refused" },
    ]);
  });

  it("holds back a word for age-restricted goods, and names each one", async () => {
    const s = await store([], { words: BEER });
    const all = await sorted(s, [
      item({ name: "Beer bread", description: "With gin" }),
      item({ name: "Root beer" }),
      item({ name: "Gin", cents: undefined, said: "" }),
    ]);
    expect(all.map((one) => one.problems)).toEqual([
      [{ kind: "word", words: ["beer", "gin"] }],
      [],
      [{ kind: "price" }, { kind: "word", words: ["gin"] }],
    ]);
  });
});

describe("what the store says of an item", () => {
  it("is checked before it is sent: what cannot be saved is said at its field", async () => {
    const one = only(await sorted(await store(), [item({ size: "10 lb", brand: "Tilda" })])).item;
    expect(corrected(one, { price: "12.999", name: " " })).toEqual({
      errors: { price: "errPrice", name: "errName" },
    });
    expect(corrected(one, { size: "b".repeat(41), tax: "" })).toEqual({
      errors: { size: "errLong", tax: "errTax" },
    });
    // Nothing typed, or the same again: there is nothing to save.
    expect(corrected(one, {})).toEqual({ errors: {} });
    expect(corrected(one, { price: "12,99", size: "10 lb" })).toEqual({ errors: {} });
  });

  it("keeps every other field as it is, and clears one that was emptied", async () => {
    const s = await store();
    const words = { description: "Aged two years", brand: "Tilda", size: "10 lb" };
    const one = only(await sorted(s, [item(words)])).item;
    const right = corrected(one, { price: "13,49 $", brand: "", name: "=Basmati rice" });
    if (!("fields" in right)) throw new Error("not taken");
    const now = await save(s, one, { kind: "fields", fields: right.fields });
    expect(now).toMatchObject({
      ...{ name: "Basmati rice", size: "10 lb", brand: "", cents: 1349, state: "ready" },
      ...{ description: "Aged two years", tax: "grocery", id: one.id, importId: one.importId },
    });
  });

  it("is said once when its answer is lost, and when it is pressed twice", async () => {
    const s = await store([], { words: BEER });
    const one = only(await sorted(s, [item({ name: "Beer bread" })])).item;
    s.odd = (method, n) => (method === "saveImportItem" && n === 1 ? "lost" : undefined);
    const now = await save(s, one, { kind: "mistake", word: "beer" });
    expect(now).toMatchObject({ state: "ready", words: [] });
    await save(s, one, { kind: "mistake", word: "beer" }).catch(() => undefined);
    expect(s.mistaken.filter(({ word }) => word === "beer")).toHaveLength(1);
    expect(s.mistaken[0]).toMatchObject({ itemName: "Beer bread" });
  });

  it("lifts one word at a time, and nothing else", async () => {
    const s = await store([], { words: BEER });
    const one = only(await sorted(s, [item({ name: "Beer bread with gin" })])).item;
    const half = await save(s, one, { kind: "mistake", word: "beer" });
    expect(half).toMatchObject({ state: "needs_fix", words: ["gin"] });
    // Other words settle it too, with nothing kept about anybody.
    const right = corrected(half, { name: "Soda bread" });
    if (!("fields" in right)) throw new Error("not taken");
    expect(await save(s, half, { kind: "fields", fields: right.fields })).toMatchObject({
      ...{ state: "ready", words: [] },
    });
    expect(s.mistaken).toHaveLength(1);
  });

  it("does not bring back or change one that is a listing by now", async () => {
    const s = await store();
    const one = only(await sorted(s, [item()])).item;
    await publishItems(s.door, [one], () => undefined);
    for (const what of [{ kind: "leave" }, { kind: "back" }] as const)
      expect(await saveItem(s.door, one, what)).toMatchObject({ code: "INVALID_TRANSITION" });
  });

  it("can be put back after it was left out, as it was", async () => {
    const s = await store();
    const one = only(await sorted(s, [item({ size: "1 L" })])).item;
    const out = await save(s, one, { kind: "leave" });
    expect(out.state).toBe("dropped");
    expect(await save(s, out, { kind: "back" })).toMatchObject({
      ...{ state: "ready", size: "1 L", cents: 1299 },
    });
  });
});

describe("reading only what a change could have touched", () => {
  it("reads the pages its likes are on, and keeps the rest", async () => {
    const s = await store();
    const many = Array.from({ length: 120 }, (_, i) => item({ name: `Item ${String(i)}` }));
    const d = await drafted(s, [item(), ...many, item({ cents: 1400 })]);
    const drafts = await d.read();
    const all = must(drafts[0]).items;
    const [first, last] = [must(all[0]), must(all.at(-1))];
    await save(s, first, { kind: "leave" });
    const calls = s.of("getImport").length;
    const came = await rereadPages(s.door, drafts, [first, last]);
    expect(s.of("getImport").length - calls).toBe(2);
    const now = came.kind === "read" ? must(came.value[0]).items : [];
    expect(now).toHaveLength(122);
    expect([now[0]?.state, now[1]?.state, now.at(-1)?.state]).toEqual([
      ...["dropped", "ready", "ready"],
    ]);
  });
});

describe("publishing", () => {
  const many = (n: number): FileItem[] =>
    Array.from({ length: n }, (_, i) => item({ name: `Item ${String(i)}` }));
  const ready = async (d: Awaited<ReturnType<typeof drafted>>): Promise<DraftItem[]> =>
    (await d.read()).flatMap(({ items }) => items.filter(({ state }) => state === "ready"));
  const run = async (s: Service, items: DraftItem[]) => {
    const came: Record<string, string> = {};
    const stop = await publishItems(s.door, items, (results) => Object.assign(came, results));
    return { stop, came: Object.values(came) };
  };

  it("adds each item once, in calls the service has time for", async () => {
    const s = await store([{ name: "Item 1", priceCents: 700 }, { name: "Item 2" }]);
    s.touch("Item 2", { priceCents: 1299 });
    const d = await drafted(s, many(60));
    const { stop, came } = await run(s, await ready(d));
    expect(stop).toBeUndefined();
    expect(came.sort().join()).toMatch(/^(added,){58}same,updated$/);
    expect(s.of("publishImport").map(({ body }) => (body["itemIds"] as string[]).length)).toEqual([
      ...[PUBLISH_ITEMS, PUBLISH_ITEMS, 10],
    ]);
    expect(s.rows).toHaveLength(60);
    expect(s.row("Item 5")).toMatchObject({ priceCents: 1299, inStock: true, active: true });
    expect((await unfinished(s.door)) as object).toMatchObject({ value: [] });
  });

  it("knows a call landed though its answer was lost, and adds nothing twice", async () => {
    const s = await store();
    const d = await drafted(s, many(60));
    s.odd = (method, n) => (method === "publishImport" && n % 2 === 1 ? "lost" : undefined);
    const { stop, came } = await run(s, await ready(d));
    expect(stop).toBeUndefined();
    expect(came).toEqual(Array(60).fill("added"));
    expect(s.rows).toHaveLength(60);
  });

  it("knows its own new items, whichever call or tab saved them", async () => {
    const s = await store([{ name: "Item 1", priceCents: 700 }]);
    const d = await drafted(s, many(3));
    const items = await ready(d);
    await run(s, items);
    // Asked again by a tab that did not hear: added, not "on your list already".
    expect((await run(s, items)).came).toEqual(["added", "same", "added"]);
    expect(s.rows).toHaveLength(3);
  });

  it("stops when it cannot be sure, and what landed is on the list of what is saved", async () => {
    const s = await store();
    const d = await drafted(s, many(60));
    s.odd = (method, n) =>
      method === "publishImport" && n >= 2 ? (n === 2 ? "lost" : LOST) : undefined;
    const { stop } = await run(s, await ready(d));
    expect(stop).toMatchObject({ kind: "stopped", isUnsure: true });
    s.odd = () => undefined;
    // A reload, or another device, reads what is true and does the rest.
    expect(await ready(d)).toHaveLength(60 - 2 * PUBLISH_ITEMS);
    expect((await run(s, await ready(d))).stop).toBeUndefined();
    expect(s.rows).toHaveLength(60);
  });

  it("is once for two tabs, two devices and two people at the same moment", async () => {
    const s = await store([{ name: "Item 1", priceCents: 700 }]);
    const d = await drafted(s, many(60));
    const items = await ready(d);
    // The three take turns, so every fourth call is another one's.
    s.odd = (method, n) => (method === "publishImport" && n % 4 === 0 ? "lost" : undefined);
    const runs = await Promise.all([run(s, items), run(s, items), run(s, [...items].reverse())]);
    expect(runs.map(({ stop }) => stop)).toEqual([undefined, undefined, undefined]);
    expect(s.rows).toHaveLength(60);
    expect(new Set(s.rows.map(({ name }) => name)).size).toBe(60);
  });

  it("is once for two lists of the same items", async () => {
    const s = await store();
    const one = await drafted(s, many(30));
    const two = await drafted(s, many(31));
    expect(one.ids).not.toEqual(two.ids);
    await Promise.all([run(s, await ready(one)), run(s, await ready(two))]);
    expect(s.rows).toHaveLength(31);
  });

  it("names one the service will not take, and publishes the others", async () => {
    const s = await store();
    const d = await drafted(s, [...many(2), item({ cents: undefined, said: "" })]);
    const all = must((await d.read())[0]).items;
    expect((await run(s, all)).came).toEqual(["added", "added", "refused"]);
  });

  it("stops when the list was thrown away meanwhile, or the session is over", async () => {
    const s = await store();
    const d = await drafted(s, many(2));
    const items = await ready(d);
    s.odd = () => no(401, "UNAUTHENTICATED");
    expect((await run(s, items)).stop).toEqual({ kind: "ended" });
    s.odd = () => undefined;
    await throwAway(s.door, must(d.ids[0]));
    expect((await run(s, items)).stop).toMatchObject({ code: "INVALID_TRANSITION" });
    expect(s.rows).toHaveLength(0);
  });

  it("shows a hidden one again, once, and leaves the rest of it alone", async () => {
    const s = await store([
      { name: "Rice", active: false, inStock: false, brand: "Tilda", stockQty: 4 },
    ]);
    const id = must(s.row("Rice")).id;
    s.odd = (method, n) => (method === "upsertProduct" && n === 1 ? "lost" : undefined);
    expect(await showAgain(s.door, id)).toEqual({ kind: "read", value: true });
    expect(s.row("Rice")).toMatchObject({
      ...{ active: true, inStock: false, brand: "Tilda", stockQty: 4, priceCents: 1299 },
    });
    const calls = s.of("upsertProduct").length;
    // Somebody showed it already.
    expect(await showAgain(s.door, id)).toEqual({ kind: "read", value: true });
    expect(s.of("upsertProduct")).toHaveLength(calls);
    expect(await showAgain(s.door, idOf(999))).toMatchObject({ code: "NOT_FOUND" });
  });
});
