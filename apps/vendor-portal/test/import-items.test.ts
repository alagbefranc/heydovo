import { describe, expect, it } from "vitest";

import type { ProductRow } from "../src/lib/catalogue";
import {
  type FileItem,
  cellCents,
  cellText,
  compare,
  itemsOf,
  maybeCents,
  short,
} from "../src/lib/import-items";
import type { Choice, Sheet } from "../src/lib/import-sheet";

/** A cell as text and as a price, and which of a file's items the store has to look at. */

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

const item = (change: Partial<FileItem> = {}): FileItem => ({
  ...{ row: 2, name: "Rice", size: "", brand: "", description: "" },
  ...{ cents: 1299, said: "12.99", was: "" },
  ...change,
});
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

describe("the file's rows as items", () => {
  const sheet = {
    columns: ["Nom", "Prix", "Format", "Code"],
    rows: [
      { line: 2, cells: [" Riz\nbasmati ", "12,99 $", "10 lb", "77"] },
      { line: 3, cells: ["=Igname", "selon arrivage", "", "78"] },
    ],
  };

  it("takes only the chosen columns, the price in cents and as the file says it", () => {
    expect(itemsOf(sheet, ["name", "price", "size", "none"])).toEqual([
      item({ name: "Riz basmati", said: "12,99 $", size: "10 lb" }),
      // What it said before the sign was taken off, for the store to see.
      item({ row: 3, name: "Igname", cents: undefined, said: "selon arrivage", was: "=Igname" }),
    ]);
  });

  it("leaves a column nobody chose empty, never guessed", () => {
    const [first] = itemsOf(sheet, ["name", "none", "none", "none"]);
    expect(first).toMatchObject({ cents: undefined, said: "", size: "" });
  });

  it("keeps what the sign was taken off, whichever text it was in", () => {
    const rows = [{ line: 2, cells: ["Peas", "5.00", "", "-18°C, keep frozen"] }];
    const [peas] = itemsOf({ ...sheet, rows }, ["name", "price", "size", "description"]);
    expect(peas).toMatchObject({ description: "18°C, keep frozen", was: "-18°C, keep frozen" });
  });

  it("reads a price in cents once the store says they are", () => {
    const prices = (...cells: string[]): (number | string | undefined)[] =>
      itemsOf(
        { columns: ["Price"], rows: cells.map((cell, i) => ({ line: i + 2, cells: [cell] })) },
        ["price"],
        { isCents: true },
      ).map(({ cents, said }) => cents ?? said);
    expect(prices("499", "1 299", "5", "1299000")).toEqual([499, 1299, 5, 1_299_000]);
    expect(prices("0", "free")).toEqual(["0", "free"]);
  });

  it("takes a cell of nothing anybody can see for an empty one", () => {
    // A filler letter, a joiner, a mark that only changes how a sign is drawn: the service drops
    // them, and would refuse the row, and the whole call with it, when nothing else is in it.
    const rows = ["\u3164", "\u200d", "\ufe0f"].map((cell, i) => ({
      ...{ line: i + 2, cells: [cell, cell] },
    }));
    const all = itemsOf({ columns: ["Name", "Price"], rows }, ["name", "price"]);
    expect(all.map(({ name, said }) => name + said)).toEqual(["", "", ""]);
    expect(compare(all, []).blank).toEqual([2, 3, 4]);
  });

  it("reads a number Excel worked out to the cent", () => {
    const rows = [{ line: 2, cells: ["Soup", "14.289"], numbers: new Set(["14.289"]) }];
    expect(itemsOf({ columns: ["a", "b"], rows }, ["name", "price"])[0]?.cents).toBe(1429);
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

describe("what of a file the store has to look at", () => {
  /** Each row's place: to look at, already on the list, twice in the file, or nothing in it. */
  const places = (items: FileItem[], list: ProductRow[] = []): string => {
    const came = compare(items, list);
    return items
      .map(({ row }) =>
        came.send.some((one) => one.row === row)
          ? "send"
          : came.same.some((one) => one.row === row)
            ? "same"
            : came.twice.some((one) => one.row === row)
              ? "twice"
              : came.blank.includes(row)
                ? "blank"
                : "lost",
      )
      .join(" ");
  };

  it("is every new item, and every one with something to settle", () => {
    expect(places([item()])).toBe("send");
    expect(places([item({ name: "" })])).toBe("send");
    expect(places([item({ cents: undefined, said: "market price" })])).toBe("send");
    expect(places([item({ cents: undefined, said: "" })])).toBe("send");
  });

  it("is not a row with neither a name nor a price: there is nothing to save", () => {
    const row = item({ name: "", cents: undefined, said: "", size: "10 lb" });
    expect(places([row])).toBe("blank");
    expect(compare([row], []).blank).toEqual([2]);
  });

  it("is not one on the list already, at that price", () => {
    expect(places([item()], [held()])).toBe("same");
    expect(places([item({ cents: 1349 })], [held()])).toBe("send");
  });

  it("knows an item by its name and size, however they are spaced or written", () => {
    const list = [held({ name: "Huile  d'Olive", sizeLabel: "1.5 L" })];
    expect(places([item({ name: "huile d'olive", size: "1,5l" })], list)).toBe("same");
    expect(places([item({ name: "Cre\u0300me" })], [held({ name: "Cr\u00e8me" })])).toBe("same");
    // The service keeps no joiners.
    expect(places([item({ name: "می\u200cخواهم" })], [held({ name: "میخواهم" })])).toBe("same");
    // Pasta and a spread are two words, and another size is another item.
    expect(places([item({ name: "Pâte" })], [held({ name: "Pâté" })])).toBe("send");
    expect(places([item({ size: "2 lb" })], [held({ sizeLabel: "10 lb" })])).toBe("send");
  });

  it("is one the store has hidden, at any price: it can be shown again", () => {
    expect(places([item()], [held({ active: false })])).toBe("send");
    // Not when the store still sells it under that name.
    const list = [held({ id: "p0", active: false, priceCents: 999 }), held()];
    expect(places([item()], list)).toBe("same");
  });

  it("is one of two that say the same, and both when their prices differ", () => {
    const rows = [item(), item({ row: 3, name: "RICE " })];
    expect(places(rows)).toBe("send twice");
    expect(places([item(), item({ row: 3, cents: 1400 })])).toBe("send send");
    expect(places([item(), item({ row: 3 }), item({ row: 4, cents: 1400 })])).toBe(
      "send twice send",
    );
    // One of the two is the price the list has: which one is right is the store's to say.
    expect(places([item(), item({ row: 3, cents: 1400 })], [held()])).toBe("send send");
  });

  it("is each brand of one name and size, and nothing when the list has them both", () => {
    const a = item({ brand: "Tilda", cents: 1599 });
    const b = item({ row: 3, brand: "Zebra" });
    expect(places([a, b])).toBe("send send");
    expect(places([a, { ...b, cents: 1599 }])).toBe("send send");
    // Written another way it is one brand, and a row without a brand can be either.
    expect(places([a, { ...b, brand: " TILDA", cents: 1599 }])).toBe("send twice");
    expect(places([a, { ...b, brand: "", cents: 1599 }])).toBe("send twice");
    // One is on the list, and the list does not say which.
    expect(places([a, b], [held()])).toBe("send send");
    const list = [held({ priceCents: 1599 }), held({ id: "p2" })];
    expect(places([a, b], list)).toBe("same same");
    expect(places([a, { ...b, cents: 1399 }], list)).toBe("send send");
  });

  it("does not choose between two of the store's own, unless both have the price", () => {
    const list = [held(), held({ id: "p2" })];
    expect(places([item()], list)).toBe("same");
    expect(places([item({ cents: 1400 })], list)).toBe("send");
    expect(places([item()], [held(), held({ id: "p2", priceCents: 1400 })])).toBe("send");
  });

  it("keeps the store's own words on an item it has: only the price is taken from the file", () => {
    const rows = [item({ cents: 1349, description: "New words" })];
    expect(compare(rows, [held()]).send).toEqual([item({ cents: 1349 })]);
    expect(compare(rows, []).send).toEqual(rows);
  });
});
