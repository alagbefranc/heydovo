import { describe, expect, it } from "vitest";

import { type FileRow, readCsv } from "../src/lib/import-csv";
import {
  type Choice,
  MAX_COLUMNS,
  MAX_ROWS,
  choicesFor,
  examplesOf,
  guess,
  recallChoices,
  rememberChoices,
  sheetOf,
} from "../src/lib/import-sheet";

/** Which row names the columns, what each column is, and the choice kept on the device. */
const records = (text: string): FileRow[] => {
  const read = readCsv(new TextEncoder().encode(text));
  if (!read.ok) throw new Error(read.problem);
  return read.records;
};
const sheet = (text: string) => {
  const read = sheetOf(records(text));
  if (!read.ok) throw new Error(read.problem);
  return read.sheet;
};

describe("the row that names the columns", () => {
  it("is the first one, and every item keeps its row number", () => {
    expect(sheet("Item,Price\nRice,12.99\n\nYam,5\n")).toEqual({
      columns: ["Item", "Price"],
      rows: [
        { line: 2, cells: ["Rice", "12.99"] },
        { line: 4, cells: ["Yam", "5"] },
      ],
    });
  });

  it("is found under a till's own title lines", () => {
    const read = sheet(
      "Corner Market,,\nInventory 2026-12-01,,\nProduit,Prix,Format\nRiz,12,10 lb\n",
    );
    expect(read.columns).toEqual(["Produit", "Prix", "Format"]);
    expect(read.rows).toEqual([{ line: 4, cells: ["Riz", "12", "10 lb"] }]);
  });

  it("is taken in a language this page does not know, when no price is in it", () => {
    expect(sheet("Artículo,Precio\nArroz,12.99\n").columns).toEqual(["Artículo", "Precio"]);
  });

  it("is only supposed when it says nothing this page knows, and the store can say it is an item", () => {
    const file = "Yam,market price\nRice,12.99\nMillet,3.25,soon\n";
    const supposed = sheet(file);
    expect(supposed).toMatchObject({ columns: ["Yam", "market price", ""], isSupposed: true });
    expect(supposed.rows).toHaveLength(2);
    const said = sheetOf(records(file), { isFirstItem: true });
    expect(said).toMatchObject({
      ok: true,
      sheet: { columns: ["", "", ""], rows: [{ line: 1 }, { line: 2 }, { line: 3 }] },
    });
    expect(sheet("Item,Price\nRice,12.99\n").isSupposed).toBeUndefined();
    expect(sheet("Rice,12.99\nYam,5\n").isSupposed).toBeUndefined();
  });

  it("is missing when the first row is already an item, which is then kept", () => {
    expect(sheet("Rice,12.99\nYam,5\n")).toEqual({
      columns: ["", ""],
      rows: [
        { line: 1, cells: ["Rice", "12.99"] },
        { line: 2, cells: ["Yam", "5"] },
      ],
    });
  });
});

describe("the columns", () => {
  it("leaves out the ones with nothing in them, and evens out short rows", () => {
    expect(sheet("Name,,Price,Size\nRice,,12\nYam,,5,1 lb,\n")).toEqual({
      columns: ["Name", "Price", "Size"],
      rows: [
        { line: 2, cells: ["Rice", "12", ""] },
        { line: 3, cells: ["Yam", "5", "1 lb"] },
      ],
    });
  });

  it("keeps a cell past the last named column", () => {
    expect(sheet("Name,Price\nRice,12,10 lb\n").columns).toEqual(["Name", "Price", ""]);
  });
});

describe("the limits", () => {
  const many = (n: number): string => `Name,Price\n${"Rice,1\n".repeat(n)}`;

  it("takes as many items as it says, and no more", () => {
    expect(sheet(many(MAX_ROWS)).rows).toHaveLength(MAX_ROWS);
    expect(sheetOf(records(many(MAX_ROWS + 1)))).toEqual({ ok: false, problem: "tooManyRows" });
  });

  it("takes as many columns as it says, and no more", () => {
    const row = (n: number, cell: string): string => `${Array(n).fill(cell).join(",")}\n`;
    expect(sheetOf(records(row(MAX_COLUMNS, "a") + row(MAX_COLUMNS, "1"))).ok).toBe(true);
    expect(sheetOf(records(row(MAX_COLUMNS + 1, "a") + row(MAX_COLUMNS + 1, "1")))).toEqual({
      ok: false,
      problem: "tooManyColumns",
    });
  });

  it("says when there are names for the columns and nothing under them", () => {
    expect(sheetOf(records("Name,Price\n"))).toEqual({ ok: false, problem: "empty" });
  });
});

describe("guessing what a column is", () => {
  it.each<[string, Choice[]]>([
    ["Item,Price,Size,Description,Brand", ["name", "price", "size", "description", "brand"]],
    ["Produit;Prix;Format;Description;Marque", ["name", "price", "size", "description", "brand"]],
    ["Nom du produit;Prix de vente;Taille", ["name", "price", "size"]],
    ["Nom de l'article;Prix unitaire;Poids", ["name", "price", "size"]],
    ["Plat;Prix ($)", ["name", "price"]],
    ["PRODUCT_NAME,RETAIL PRICE,Pack size", ["name", "price", "size"]],
    // Square's, Shopify's and Clover's own exports.
    ["Token,Item Name,Variation Name,SKU,Price", ["none", "name", "size", "none", "price"]],
    ["Handle,Title,Body (HTML),Vendor,Variant Price", ["none", "name", "none", "none", "price"]],
    ["Clover ID,Name,Alternate Name,Price", ["none", "name", "none", "price"]],
  ])("%s", (names, choices) => {
    const sep = names.includes(";") ? ";" : ",";
    expect(guess(names.split(sep))).toEqual(choices);
  });

  it("takes the description for the name only when nothing else names the item", () => {
    expect(guess(["Code", "Description", "Prix"])).toEqual(["none", "name", "price"]);
    expect(guess(["Description", "Name", "Price"])).toEqual(["description", "name", "price"]);
  });

  it("uses each thing once, and the better name for it", () => {
    expect(guess(["Price", "Unit price", "Name", "Item name"])).toEqual([
      "price",
      "none",
      "none",
      "name",
    ]);
  });

  it("never takes a cost, a sale price, a tax or an allergen for something else", () => {
    expect(
      guess(["Cost", "Coût", "Sale price", "Prix réduit", "Tax", "Allergens", "Contains alcohol"]),
    ).toEqual(Array(7).fill("none"));
  });
});

describe("the choice kept on this device", () => {
  const storage = (): Storage & { text: () => string } => {
    const kept = new Map<string, string>();
    return {
      getItem: (key: string) => kept.get(key) ?? null,
      setItem: (key: string, value: string) => void kept.set(key, value),
      text: () => JSON.stringify([...kept]),
    } as unknown as Storage & { text: () => string };
  };
  const columns = ["Code", "Désignation maison", "Montant"];
  const choices: Choice[] = ["none", "name", "price"];

  it("comes back for a file with the same columns, before any guess", async () => {
    const kept = storage();
    expect(await choicesFor(kept, columns)).toEqual(["none", "none", "none"]);
    await rememberChoices(kept, columns, choices);
    expect(await recallChoices(kept, columns)).toEqual(choices);
    expect(await choicesFor(kept, columns)).toEqual(choices);
    expect(await recallChoices(kept, [...columns, "Taille"])).toBeUndefined();
  });

  it("holds nothing the file said, not even the columns' names", async () => {
    const kept = storage();
    await rememberChoices(kept, columns, choices);
    for (const name of columns) expect(kept.text()).not.toContain(name);
  });

  it("keeps the last few files' choices, not every one", async () => {
    const kept = storage();
    for (let n = 0; n < 12; n += 1) await rememberChoices(kept, [`Column ${String(n)}`], ["name"]);
    expect(await recallChoices(kept, ["Column 0"])).toBeUndefined();
    expect(await recallChoices(kept, ["Column 11"])).toEqual(["name"]);
  });

  it("is not kept for a file whose columns have no names", async () => {
    const kept = storage();
    await rememberChoices(kept, ["", ""], ["name", "price"]);
    expect(await recallChoices(kept, ["", ""])).toBeUndefined();
  });

  it("is only a help: a storage that refuses or was tampered with is no choice", async () => {
    const refuses = {
      getItem: () => {
        throw new Error("refused");
      },
      setItem: () => {
        throw new Error("refused");
      },
    };
    await rememberChoices(refuses, columns, choices);
    expect(await recallChoices(refuses, columns)).toBeUndefined();
    for (const text of ["{", "[]", '{"a":1}', "null"]) {
      const odd = { getItem: () => text, setItem: () => undefined };
      expect(await recallChoices(odd, columns)).toBeUndefined();
    }
  });
});

describe("the rows shown as examples", () => {
  const row = (line: number, ...cells: string[]) => ({ line, cells });

  it("are three that say the most, as they stand in the file", () => {
    const rows = [
      row(2, "Rice", "", ""),
      row(3, "Yam", "5", "A root"),
      row(4, "", "", ""),
      row(5, "Oil", "9", ""),
      row(6, "Beans", "3", "Black-eyed"),
    ];
    expect(examplesOf({ columns: ["a", "b", "c"], rows }).map(({ line }) => line)).toEqual([
      3, 5, 6,
    ]);
    expect(examplesOf({ columns: ["a"], rows: rows.slice(0, 1) })).toHaveLength(1);
  });
});
