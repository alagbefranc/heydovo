import { describe, expect, it } from "vitest";

import type { ProductRow } from "../src/lib/catalogue";
import {
  type Item,
  type Sorted,
  cellCents,
  cellText,
  itemsOf,
  maybeCents,
  short,
  sortItems,
  typed,
} from "../src/lib/import-items";
import type { Choice, Sheet } from "../src/lib/import-sheet";
import { itemWith } from "./fake-catalogue";

/** A cell as text and as a price, and each item against the file and the store's own list. */

describe("a price", () => {
  it.each<[string, number]>([
    ["12.99", 1299],
    ["$12.99", 1299],
    ["12,99 $", 1299],
    ["12,99\u00a0$", 1299],
    ["1 299,00", 129_900],
    ["1\u202f299,00 $", 129_900],
    ["1,299.00", 129_900],
    ["$1,299.00", 129_900],
    ["1.299,00", 129_900],
    ["12 345", 1_234_500],
    ["12", 1200],
    ["12.9", 1290],
    ["12.9900", 1299],
    [".99", 99],
    ["CAD 12.99", 1299],
    ["12.99 CAD", 1299],
    ["CA$12.99", 1299],
    ["C$ 12.99", 1299],
    ["99,999.99", 9_999_999],
  ])("%j is %i cents", (text, cents) => {
    expect(cellCents(text)).toBe(cents);
  });

  it.each([
    // A thousand and something, or a price with three decimals.
    "1,299",
    "1.299",
    "12.990",
    "12.995",
    // Not two decimals either, in a text: nobody types a price so.
    "13.6395",
    "1,2345",
    "1,29,900",
    "1 29",
    // Not one price above zero.
    "",
    "0",
    "0.00",
    "-5.00",
    "(5.00)",
    "2 for $5",
    "2/5.00",
    "5-7",
    "12.99/lb",
    "12.99 USD",
    "US$12.99",
    "€12.99",
    "market price",
    "12.99.1",
    "1e3",
    "100,000.00",
    "١٢",
  ])("%j is not guessed", (text) => {
    expect(cellCents(text)).toBeUndefined();
  });

  it.each([
    ["13.6395", 1364],
    ["13.6349", 1363],
    ["1.005", 101],
    ["0.99999999", 100],
    ["1299", 129_900],
    ["0.001", undefined],
  ])("%j is %s cents when Excel keeps it as a number", (text, cents) => {
    expect(cellCents(text, true)).toBe(cents);
  });
});

describe("a cell's text", () => {
  it("is on one line, without what cannot be seen", () => {
    expect(cellText("  Long\r\ngrain\t rice\u00a0\u200b ")).toBe("Long grain rice");
    // A mark that turns the text after it around, to pass one name for another.
    expect(cellText("Rice\u202egnp.exe")).toBe("Ricegnp.exe");
    expect(cellText("e\u0301pice\u0000s")).toBe("épice s");
  });

  it("keeps the joiners some alphabets are written with", () => {
    expect(cellText("ക്\u200dഷ می\u200cخواهم")).toBe("ക്\u200dഷ می\u200cخواهم");
  });

  it.each<[string, string]>([
    ['=HYPERLINK("http://evil.example","Rice")', 'HYPERLINK("http://evil.example","Rice")'],
    ["=1+1", "1+1"],
    ["+Rice", "Rice"],
    ["-Rice", "Rice"],
    ["@SUM(A1)", "SUM(A1)"],
    [" \t=cmd|' /C calc'!A0", "cmd|' /C calc'!A0"],
    ["=+-@Rice", "Rice"],
    ["= = Rice", "Rice"],
    ["＝1+1", "1+1"],
    ["\u200b=1+1", "1+1"],
    // How spreadsheets keep the zeros in front of a code.
    ['="Rice"', "Rice"],
    ["-", ""],
  ])("%j can never start a formula: %j", (text, plain) => {
    expect(cellText(text)).toBe(plain);
  });

  it("leaves those signs alone anywhere else", () => {
    expect(cellText("Half-and-half = 10% + cream @ 1 L")).toBe("Half-and-half = 10% + cream @ 1 L");
  });
});

const item = itemWith;
const held = (change: Partial<ProductRow> = {}): ProductRow => ({
  id: "p1",
  locationId: "l1",
  name: "Rice",
  sizeLabel: undefined,
  priceCents: 1299,
  salePriceCents: undefined,
  inStock: true,
  imageKey: undefined,
  active: true,
  ...change,
});
const sorted = (items: Item[], list: ProductRow[] = []): Sorted[] => sortItems(items, list);
const only = (one: Item, list: ProductRow[] = []): Sorted | undefined => sorted([one], list)[0];

describe("the file's rows as items", () => {
  const sheet = {
    columns: ["Nom", "Prix", "Format", "Code"],
    rows: [
      { line: 2, cells: [" Riz\nbasmati ", "12,99 $", "10 lb", "77"] },
      { line: 3, cells: ["=Igname", "selon arrivage", "", "78"] },
    ],
  };

  it("takes only the chosen columns, the price as its field shows it, and the batch's tax", () => {
    expect(
      itemsOf(sheet, ["name", "price", "size", "none"], { tax: "grocery", lang: "fr" }),
    ).toEqual([
      item({ id: 2, name: "Riz basmati", price: "12,99", size: "10 lb" }),
      // What it said before the sign was taken off, for the store to see.
      item({ id: 3, name: "Igname", price: "", said: "selon arrivage", was: "=Igname" }),
    ]);
  });

  it("leaves a column nobody chose empty, never guessed", () => {
    const [first] = itemsOf(sheet, ["name", "none", "none", "none"], { tax: "", lang: "en" });
    expect(first).toMatchObject({ price: "", said: "", size: "", tax: "" });
  });

  it("keeps what the sign was taken off, whichever text it was in", () => {
    const rows = [{ line: 2, cells: ["Peas", "5.00", "", "-18°C, keep frozen"] }];
    const [peas] = itemsOf({ ...sheet, rows }, ["name", "price", "size", "description"], {
      ...{ tax: "", lang: "en" },
    });
    expect(peas).toMatchObject({ description: "18°C, keep frozen", was: "-18°C, keep frozen" });
  });

  it("reads a price in cents once the store says they are", () => {
    const prices = (...cells: string[]): string[] =>
      itemsOf(
        { columns: ["Price"], rows: cells.map((cell, i) => ({ line: i + 2, cells: [cell] })) },
        ["price"],
        { tax: "", lang: "en", isCents: true },
      ).map(({ price, said }) => price || said);
    expect(prices("499", "1 299", "5", "1299000")).toEqual(["4.99", "12.99", "0.05", "12990.00"]);
    expect(prices("0", "4.99", "free")).toEqual(["0", "4.99", "free"]);
  });
});

describe("a price column that may be in cents", () => {
  const sheet = (...prices: string[]): Sheet => ({
    columns: ["Item", "Price"],
    rows: prices.map((price, i) => ({ line: i + 2, cells: ["Rice", price] })),
  });
  const choices: Choice[] = ["name", "price"];
  const list = (n: number, priceCents: number): ProductRow[] =>
    Array.from({ length: n }, () => held({ priceCents }));

  it("is asked about when no price has decimals and the usual one is $100 or more", () => {
    expect(maybeCents(sheet("499", "1299", "85", "349", "2 599"), choices, [])).toBe(499);
    // The usual one is the one in the middle: a few dear items do not make a till's cents.
    expect(maybeCents(sheet("5", "12", "8", "1200", "900"), choices, [])).toBeUndefined();
    expect(maybeCents(sheet("", "market price"), choices, [])).toBeUndefined();
    expect(maybeCents(sheet("499"), ["name", "none"], [])).toBeUndefined();
  });

  it("is not when one of them is plainly dollars", () => {
    expect(maybeCents(sheet("499", "1299", "3.49"), choices, [])).toBeUndefined();
    expect(maybeCents(sheet("499.00", "1299.00"), choices, [])).toBeUndefined();
    expect(maybeCents(sheet("$499", "$1299"), choices, [])).toBeUndefined();
  });

  it("goes by the store's own usual price where it sells enough to have one", () => {
    // A furniture store: 450 is a chair, 45000 is not.
    expect(maybeCents(sheet("450", "600"), choices, list(10, 45_000))).toBeUndefined();
    expect(maybeCents(sheet("45000", "60000"), choices, list(10, 45_000))).toBe(60000);
    // A corner store, where nothing is near $60.
    expect(maybeCents(sheet("60", "75"), choices, list(10, 499))).toBe(75);
    expect(maybeCents(sheet("60", "75"), choices, list(9, 499))).toBeUndefined();
  });
});

describe("a long text", () => {
  it("is cut short where it is shown, and never in the middle of a letter", () => {
    expect(short("Rice", 4)).toBe("Rice");
    expect(short("Basmati rice", 8)).toBe("Basmati…");
    expect(short("🍚".repeat(9), 4)).toBe("🍚🍚🍚…");
    expect(short("a".repeat(100_000))).toHaveLength(80);
  });
});

describe("what needs the store", () => {
  it("is nothing for a named item with a price and a tax type", () => {
    expect(only(item())).toMatchObject({ state: "ready", change: { kind: "add" }, problems: [] });
  });

  it.each<[string, Partial<Item>, string]>([
    ["no name", { name: " " }, "name"],
    ["a name that is only a sign", { name: "=" }, "name"],
    ["a long name", { name: "a".repeat(121) }, "nameLong"],
    ["no price", { price: "" }, "price"],
    ["an unclear price", { price: "1,299" }, "price"],
    ["no tax type", { tax: "" }, "tax"],
    ["a long size", { size: "a".repeat(41) }, "size"],
    ["a long brand", { brand: "a".repeat(81) }, "brand"],
    ["a long description", { description: "a".repeat(1001) }, "description"],
  ])("%s", (_, change, kind) => {
    expect(only(item(change))).toMatchObject({ state: "needs", problems: [{ kind }] });
  });

  it("counts a long text as the service does, after it is cleaned", () => {
    expect(only(item({ name: `=${"a".repeat(120)} ` }))?.state).toBe("ready");
  });

  it("is nothing for an item left out", () => {
    expect(only(item({ price: "", isOut: true }))).toMatchObject({ state: "out", problems: [] });
  });
});

describe("the same item twice in the file", () => {
  it("at one price is added once", () => {
    const rows = sorted([item(), item({ id: 3, name: "RICE " })]);
    expect(rows.map(({ state }) => state)).toEqual(["ready", "same"]);
    expect(rows[1]?.isTwice).toBe(true);
  });

  it("at two prices needs the store, until one is left out", () => {
    const items = [item(), item({ id: 3, price: "14" })];
    expect(sorted(items).map(({ state, problems }) => [state, problems])).toEqual([
      ["needs", [{ kind: "twice", cents: 1400 }]],
      ["needs", [{ kind: "twice", cents: 1299 }]],
    ]);
    expect(
      sorted([item({ isOut: true }), item({ id: 3, price: "14" })]).map((s) => s.state),
    ).toEqual(["out", "ready"]);
  });

  it("in two sizes is two items", () => {
    expect(
      sorted([item({ size: "1 lb" }), item({ id: 3, size: "10 lb", price: "14" })]).map(
        ({ state }) => state,
      ),
    ).toEqual(["ready", "ready"]);
  });
});

describe("one name and size in two brands", () => {
  const a = item({ size: "10 lb", brand: "Tilda", price: "15.99" });
  const b = item({ id: 3, size: "10 lb", brand: "Zebra", price: "14.99" });
  const row = (change: Partial<ProductRow> = {}): ProductRow =>
    held({ sizeLabel: "10 lb", priceCents: 1499, ...change });
  const states = (items: Item[], list: ProductRow[] = []): string[] =>
    sorted(items, list).map(({ state, change }) => change?.kind ?? state);

  it("is two items, at one price or at two", () => {
    expect(states([a, b])).toEqual(["add", "add"]);
    expect(states([a, { ...b, price: a.price }])).toEqual(["add", "add"]);
    // Written another way it is one brand, and a row without a brand can be either.
    expect(states([a, { ...b, brand: " TILDA" }])).toEqual(["needs", "needs"]);
    expect(states([a, { ...b, brand: "" }])).toEqual(["needs", "needs"]);
  });

  it("asks which of them the store's list has, for the list does not say its brand", () => {
    // 14.99 is on the list: it can be Zebra as it is, or Tilda before its price went up.
    expect(sorted([a, b], [row()]).map(({ problems }) => problems)).toEqual([
      [{ kind: "which", id: "p1", cents: 1499, brand: undefined }],
      [{ kind: "which", id: "p1", cents: 1499, brand: undefined }],
    ]);
  });

  it("knows the other one once the store has said it of one", () => {
    expect(states([{ ...a, is: "p1" }, b], [row()])).toEqual(["price", "add"]);
    expect(states([a, { ...b, is: "p1" }], [row()])).toEqual(["add", "same"]);
    expect(states([{ ...a, isNot: ["p1"] }, b], [row()])).toEqual(["add", "needs"]);
  });

  it("does not let both be the one on the list", () => {
    const both = sorted(
      [
        { ...a, is: "p1" },
        { ...b, is: "p1" },
      ],
      [row()],
    );
    expect(both.map(({ problems }) => problems[0]?.kind)).toEqual(["twice", "twice"]);
  });

  it("asks nothing the next time, when the list has them both", () => {
    const list = [row({ priceCents: 1599 }), row({ id: "p2" })];
    expect(states([a, b], list)).toEqual(["same", "same"]);
    expect(states([a, { ...b, price: "13.99" }], list)).toEqual(["needs", "needs"]);
  });

  it("does not take one that was just saved for the other", () => {
    const found = { saved: { 2: "added" }, refused: [], brands: {} };
    const list = [row({ priceCents: 1599 })];
    expect(sortItems([a, b], list, found).map(({ state }) => state)).toEqual(["same", "ready"]);
  });

  it("asks about a brand the save found to be another, and takes the store's word", () => {
    const found = { saved: {}, refused: [], brands: { p1: "Tilda" } };
    const one = (change: Partial<Item>): Sorted | undefined =>
      sortItems([{ ...a, ...change }], [row()], found)[0];
    expect(one({ brand: "Zebra" })?.problems).toEqual([
      { kind: "which", id: "p1", cents: 1499, brand: "Tilda" },
    ]);
    expect(one({ brand: "tilda" })?.change?.kind).toBe("price");
    expect(one({ brand: "" })?.change?.kind).toBe("price");
    expect(one({ brand: "Zebra", is: "p1" })?.change?.kind).toBe("price");
    expect(one({ brand: "Zebra", isNot: ["p1"] })?.change?.kind).toBe("add");
  });
});

describe("one the store has hidden", () => {
  const hidden = held({ active: false });

  it("stays hidden, at the same price or another, unless the store says to show it", () => {
    expect(only(item(), [hidden])).toMatchObject({ state: "same", held: { active: false } });
    const dearer = only(item({ price: "13.49" }), [hidden]);
    expect(dearer).toMatchObject({ state: "ready", held: { active: false } });
    expect(dearer?.change).toEqual({ kind: "price", productId: "p1", was: 1299, cents: 1349 });
  });

  it("is shown again on the store's word, with its price as the file has it", () => {
    const change = { kind: "price", productId: "p1", was: 1299, isShown: true };
    expect(only(item({ isShown: true }), [hidden])?.change).toEqual({ ...change, cents: 1299 });
    expect(only(item({ isShown: true, price: "13.49" }), [hidden])?.change).toEqual({
      ...{ ...change, cents: 1349 },
    });
    // Somebody showed it meanwhile.
    expect(only(item({ isShown: true }), [held()])?.state).toBe("same");
  });

  it("is not taken for one the store still sells under that name", () => {
    const list = [held({ id: "p0", active: false, priceCents: 999 }), held()];
    expect(only(item(), list)).toMatchObject({ state: "same", held: { id: "p1" } });
    expect(only(item({ size: "10 lb" }), [hidden])?.change?.kind).toBe("add");
  });
});

describe("the same list again", () => {
  it("skips what is in the store's list at the same price", () => {
    expect(only(item(), [held()])).toMatchObject({ state: "same", held: { id: "p1" } });
  });

  it("knows an item by its name and size, however they are spaced or written", () => {
    const list = [held({ name: "Huile  d'Olive", sizeLabel: "1.5 L" })];
    expect(only(item({ name: "huile d'olive", size: "1,5l" }), list)?.state).toBe("same");
    const accent = [held({ name: "Cr\u00e8me" })];
    expect(only(item({ name: "Cre\u0300me" }), accent)?.state).toBe("same");
  });

  it("offers a changed price, and nothing else of the row", () => {
    const row = item({ price: "13.49", description: "New words", tax: "general" });
    expect(only(row, [held()])).toMatchObject({
      state: "ready",
      change: { kind: "price", productId: "p1", was: 1299, cents: 1349 },
    });
  });

  it("asks for nothing it would not change on an item the store has", () => {
    const row = item({ price: "13.49", description: "a".repeat(1001), tax: "" });
    expect(only(row, [held()])?.state).toBe("ready");
  });

  it("does not put a price under the item's sale price", () => {
    const list = [held({ salePriceCents: 1099 })];
    expect(only(item({ price: "10.99" }), list)).toMatchObject({
      state: "needs",
      problems: [{ kind: "sale", cents: 1099 }],
    });
    expect(only(item({ price: "11" }), list)?.state).toBe("ready");
  });

  it("does not choose between two of the store's own", () => {
    const list = [held(), held({ id: "p2" })];
    expect(only(item(), list)?.state).toBe("same");
    expect(only(item({ price: "14" }), list)).toMatchObject({
      state: "needs",
      problems: [{ kind: "many" }],
    });
  });

  it("asks about one the store has with a size where the file has none, or the other way", () => {
    const list = [held({ sizeLabel: "10 lb" })];
    expect(only(item(), list)).toMatchObject({
      state: "needs",
      problems: [{ kind: "alike", size: "10 lb", ids: ["p1"] }],
    });
    expect(only(item({ size: "10 lb" }), [held()])).toMatchObject({
      state: "needs",
      problems: [{ kind: "alike", size: undefined, ids: ["p1"] }],
    });
    // Another size of it is another item.
    expect(only(item({ size: "2 lb" }), list)?.state).toBe("ready");
    // The store said it is another one.
    expect(only(item({ isNot: ["p1"] }), list)).toMatchObject({
      state: "ready",
      change: { kind: "add" },
    });
  });

  it("asks about one the service would not take, until something in it changes", () => {
    const found = { saved: {}, refused: [2], brands: {} };
    const [sorted] = sortItems([item()], [], found);
    expect(sorted).toMatchObject({ state: "needs", problems: [{ kind: "refused" }] });
    expect(sorted?.change).toBeUndefined();
    // On the list after all, there is nothing left to ask.
    expect(sortItems([item()], [held()], found)[0]?.state).toBe("same");
  });

  it("does not add one twice because the store called it another: once saved, it is there", () => {
    const list = [held({ sizeLabel: "10 lb" }), held({ id: "p2" })];
    expect(only(item({ isNot: ["p1"] }), list)?.state).toBe("same");
  });

  it("does not take one accent for another: they are other words", () => {
    // Pasta and a spread, corn and a cut of meat: a price must not go from one to the other.
    expect(only(item({ name: "Pâte" }), [held({ name: "Pâté" })])?.change?.kind).toBe("add");
  });
});

describe("what the store types over an item", () => {
  it("is kept as it will be saved, and a price as it reads", () => {
    expect(typed({ name: " =Rice ", price: "1 299,00 $", tax: "general" }, "en")).toEqual({
      ...{ name: "Rice", price: "1299.00", said: "", tax: "general" },
    });
  });

  it("keeps a price it cannot read where it was typed, and asks again", () => {
    const change = typed({ price: "12.999" }, "fr");
    expect(change).toEqual({ price: "12.999", said: "12.999" });
    expect(sortItems([item(change)], [])[0]?.problems).toEqual([{ kind: "price" }]);
  });
});
