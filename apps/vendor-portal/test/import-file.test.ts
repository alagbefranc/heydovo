import { afterEach, describe, expect, it, vi } from "vitest";

import { MAX_BYTES } from "../src/lib/import-csv";
import { MOST_BYTES, readFile } from "../src/lib/import-file";
import { itemsOf } from "../src/lib/import-items";
import { bestSheet, sheetOf } from "../src/lib/import-sheet";
import { type TestSheet, parts, xlsx, zip } from "./xlsx";

/**
 * A store's own file in the browser ("Add many at once"), CSV or Excel: the same rows of text with
 * the same row numbers whichever it is, or a plain reason. A workbook is somebody else's file: it is
 * measured before it is unpacked, and nothing in it is run.
 */
async function sheets(bytes: Uint8Array): Promise<[string, [number, string[]][]][]> {
  const read = await readFile(bytes);
  if (!read.ok) throw new Error(read.problem);
  return read.sheets.map(({ name, records }) => [
    name,
    records.map(({ line, cells }) => [line, cells]),
  ]);
}
const problem = async (bytes: Uint8Array): Promise<unknown> => {
  const read = await readFile(bytes);
  return read.ok ? "none" : read.problem;
};
const menu = (rows: TestSheet["rows"]): Uint8Array => xlsx({ name: "Menu", rows });

describe("a file", () => {
  it("a CSV is one sheet without a name, as it was", async () => {
    expect(await sheets(new TextEncoder().encode("Name,Price\nRice,5\n"))).toEqual([
      [
        "",
        [
          [1, ["Name", "Price"]],
          [2, ["Rice", "5"]],
        ],
      ],
    ]);
  });

  it("an Excel file is its sheets, each row by its number in Excel, blank ones left out", async () => {
    const bytes = xlsx(
      { name: "Menu", rows: { 3: ["Item", "Price"], 4: ["Jollof rice", 12.5], 7: ["Yam", 4] } },
      { name: "Empty", rows: [] },
      { name: "Drinks & more", rows: [["Cola", 2]] },
    );
    expect(await sheets(bytes)).toEqual([
      [
        "Menu",
        [
          [3, ["Item", "Price"]],
          [4, ["Jollof rice", "12.5"]],
          [7, ["Yam", "4"]],
        ],
      ],
      ["Drinks & more", [[1, ["Cola", "2"]]]],
    ]);
  });
});

describe("a workbook's sheets", () => {
  it("a hidden one is left out: an old price list, or what a formula looks up", async () => {
    const bytes = xlsx(
      { name: "Old", rows: [["Rice", 1]], isHidden: true },
      { name: "Menu", rows: [["Rice", 5]] },
    );
    expect((await sheets(bytes)).map(([name]) => name)).toEqual(["Menu"]);
  });

  it("a chart on a sheet of its own is no list", async () => {
    const files = parts([
      { name: "Sales", rows: [] },
      { name: "Menu", rows: [["Rice", 5]] },
    ]);
    const links = "xl/_rels/workbook.xml.rels";
    files["xl/chartsheets/sheet1.xml"] =
      '<chartsheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews/></chartsheet>';
    delete files["xl/worksheets/sheet1.xml"];
    files[links] = (files[links] ?? "").replace(
      'worksheet" Target="worksheets/sheet1.xml"',
      'chartsheet" Target="chartsheets/sheet1.xml"',
    );
    expect(await sheets(zip(files))).toEqual([["Menu", [[1, ["Rice", "5"]]]]]);
  });

  it("a hidden one with any sign in its name", async () => {
    const bytes = xlsx(
      { name: "Menu", rows: [["Rice", 5]] },
      { name: "A > B 'x'", isHidden: true, rows: [["Old", 4]] },
    );
    expect((await sheets(bytes)).map(([name]) => name)).toEqual(["Menu"]);
  });

  it("all of them hidden are read all the same", async () => {
    const bytes = xlsx({ name: "Menu", rows: [["Rice", 5]], isHidden: true });
    expect((await sheets(bytes)).map(([name]) => name)).toEqual(["Menu"]);
  });
});

describe("a cell of an Excel file, as text", () => {
  it("a number as Excel shows it, not as a computer keeps it", async () => {
    const rows = [["a", 12.99, 12.990000000000002, 0.1 + 0.2, 3 * 1.1, 45, 100000, 13.6395]];
    expect((await sheets(menu(rows)))[0]?.[1][0]?.[1].slice(1)).toEqual([
      ...["12.99", "12.99", "0.3", "3.3", "45", "100000", "13.6395"],
    ]);
  });

  it("a price worked out to three decimals is no thousand", async () => {
    const read = await readFile(
      menu([
        ["Name", "Price", "Size"],
        ["Rice", 14.289, "1.299"],
        ["Yam", 1.299, 0.375],
        ["Oil", "1.299", 12.99],
        ["Egusi", 13.6395, 1],
        ["Suya", "13.6395", 1],
      ]),
    );
    if (!read.ok) throw new Error(read.problem);
    const came = sheetOf(read.sheets[0]?.records ?? []);
    if (!came.ok) throw new Error(came.problem);
    const items = itemsOf(came.sheet, ["name", "price", "size"], { tax: "", lang: "en" });
    expect(items.map(({ price, said, size }) => [price, said, size])).toEqual([
      ["14.29", "", "1.299"],
      ["1.30", "", "0.375"],
      // Typed as a text, it can be either: asked.
      ["", "1.299", "12.99"],
      ["13.64", "", "1"],
      ["", "13.6395", "1"],
    ]);
  });

  it("a formula by what it last came to, never worked out; empty when it never was", async () => {
    const rows = [
      ["Rice", { formula: "A1*1.05", value: 13.65 }, { formula: 'HYPERLINK("x")' }, "x"],
    ];
    expect((await sheets(menu(rows)))[0]?.[1]).toEqual([[1, ["Rice", "13.65", "", "x"]]]);
  });

  it("a day, a yes or no, and an error", async () => {
    const rows = [["a", { day: 45000 }, true, false, { error: "#REF!" }, "z"]];
    expect((await sheets(menu(rows)))[0]?.[1]).toEqual([
      [1, ["a", "2023-03-15", "TRUE", "FALSE", "", "z"]],
    ]);
  });

  it("a text as it was typed, in any alphabet, and one that looks like a formula", async () => {
    const rows = [["ਚੌਲ", "Crème brûlée", "=1+1", '5" & <b>', "12,99 $"]];
    expect((await sheets(menu(rows)))[0]?.[1]).toEqual([
      [1, ["ਚੌਲ", "Crème brûlée", "=1+1", '5" & <b>', "12,99 $"]],
    ]);
  });
});

/** How many bytes came out of the browser's own unpacking since. */
function countUnpacked(): () => number {
  let bytes = 0;
  const Real = DecompressionStream;
  vi.stubGlobal(
    "DecompressionStream",
    class {
      readonly readable: ReadableStream<Uint8Array>;
      readonly writable: WritableStream<BufferSource>;
      constructor(format: CompressionFormat) {
        const real = new Real(format);
        this.writable = real.writable;
        this.readable = real.readable.pipeThrough(
          new TransformStream<Uint8Array, Uint8Array>({
            transform(chunk, out) {
              bytes += chunk.byteLength;
              out.enqueue(chunk);
            },
          }),
        );
      }
    },
  );
  return () => bytes;
}
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("what it cannot read", () => {
  it("an older or a locked Excel file says to save it again", async () => {
    expect(await problem(Uint8Array.of(0xd0, 0xcf, 0x11, 0xe0, 0xa1))).toBe("excel");
  });

  it("a zip that is no workbook, and one cut short", async () => {
    expect(await problem(zip({ "word/document.xml": "<w/>" }))).toBe("notCsv");
    expect(await problem(Uint8Array.of(0x50, 0x4b, 3, 4, 20, 0))).toBe("notCsv");
    const whole = menu([["Rice", 5]]);
    expect(await problem(whole.subarray(0, whole.length - 40))).toBe("notCsv");
  });

  it("a workbook without a filled cell", async () => {
    expect(await problem(xlsx({ name: "a", rows: [] }, { name: "b", rows: [[" "]] }))).toBe(
      "empty",
    );
  });

  it("no more than its limit", async () => {
    expect(await problem(new Uint8Array(MAX_BYTES + 1).fill(0x61))).toBe("tooBig");
    const book = new Uint8Array(MOST_BYTES + 1);
    book.set([0x50, 0x4b, 3, 4]);
    expect(await problem(book)).toBe("heavy");
  });

  it("an Excel file with pictures of the items is over the limit of a list, and is read", async () => {
    const files = parts([{ name: "Menu", rows: [["Rice", 5]] }]);
    // It does not pack any smaller, as a photo does not.
    const photo = Array.from({ length: 1_500_000 }, () =>
      String.fromCharCode(33 + Math.floor(Math.random() * 90)),
    ).join("");
    const bytes = zip({
      ...files,
      "xl/media/1.jpg": photo,
      "xl/media/2.jpg": photo,
      "xl/media/3.jpg": photo,
    });
    expect(bytes.length).toBeGreaterThan(MAX_BYTES);
    expect(await sheets(bytes)).toEqual([["Menu", [[1, ["Rice", "5"]]]]]);
  });

  it("a small file that unpacks to a huge one is refused before it is unpacked", async () => {
    const files = parts([{ name: "Menu", rows: [["Rice", 5]] }]);
    const sheet = "xl/worksheets/sheet1.xml";
    files[sheet] = `${files[sheet] ?? ""}${" ".repeat(60_000_000)}`;
    const bomb = zip(files);
    expect(bomb.length).toBeLessThan(MAX_BYTES);
    const unpacked = countUnpacked();
    expect(await problem(bomb)).toBe("heavy");
    expect(unpacked()).toBe(0);
  });

  /** The menu with one more cell or row, as the program that wrote it left it. */
  const withRow = (row: string): Uint8Array => {
    const files = parts([{ name: "Menu", rows: [["Rice", 5]] }]);
    const at = "xl/worksheets/sheet1.xml";
    files[at] = (files[at] ?? "").replace("</sheetData>", `${row}</sheetData>`);
    return zip(files);
  };

  const one = "<v>1</v></c>";
  it.each([
    ["the last row", `<row r="1048576"><c r="B1048576">${one}<c r="C1048576">${one}</row>`],
    ["the last column", `<row r="200"><c r="XFD200">${one}</row>`],
    [
      "the last row, in another program's words",
      "<x:row r='999999'><x:c s='1' r='J999999'><x:v>1</x:v></x:c></x:row>",
    ],
    [
      "a far row, after a row of cells without their place",
      `<row r="2">${`<c>${one}`.repeat(3_000)}</row><row r="20000"><c>${one}</row>`,
    ],
    ["a far row that only its cell tells", `<row><c r="A900000">${one}<c r="C900000">${one}</row>`],
    [
      "a far column, behind a sign that looks like the end of its cell",
      `<row r="2"><c foo=">" r="XFD2">${one}</row><row r="2000"><c r="A2000">${one}</row>`,
    ],
  ])("a cell in %s would fill the phone's memory", async (_, row) => {
    expect(await problem(withRow(row))).toBe("heavy");
  });

  it.each([
    ["a row no sheet has", '<row r="99999999999"></row>'],
    ["a row in other digits", '<row r="0x2000000"/>'],
    ["a row in a short form", '<row r="3e6"/>'],
    ["a row with a space", '<row r=" 30000000"/>'],
    ["a row spelled by its signs", '<row r="&#51;0000000"/>'],
    ["a cell in a row no sheet has", '<row><c r="A30000000"/></row>'],
    ["a cell in small letters", `<row r="2"><c r="zzz2">${one}</row>`],
    ["a cell in no letters", `<row r="2"><c r="~~~~2">${one}</row>`],
    ["a cell with two places", `<row r="2"><c r="A2" x:r="XFD2">${one}</row>`],
    ["a row that comes twice", '<row r="1"/>'],
    ["a cell that comes twice", `<row r="2"><c r="B2">${one}<c r="A2">${one}</row>`],
    ["a cell cut off", '<row r="2"><c r="A2" <v>1</v></c></row>'],
  ])("%s is no sheet a program wrote", async (_, row) => {
    expect(await problem(withRow(row))).toBe("notCsv");
  });

  it("rows and cells without their place are the next ones, as Excel takes them", async () => {
    const row = `<row><c><v>7</v></c><c/><c><v>8</v></c></row><row r="9"><c r="B9">${one}</row>`;
    expect(await sheets(withRow(row))).toEqual([
      [
        "Menu",
        [
          [1, ["Rice", "5", ""]],
          [2, ["7", "", "8"]],
          [9, ["", "1", ""]],
        ],
      ],
    ]);
  });

  it.each(["<row ", "<c ", '<c r="', "<x:", "<", '<row a="1" ', "a:"])(
    "a file of nothing but %j is refused at once",
    async (piece) => {
      const files = parts([{ name: "Menu", rows: [["Rice", 5]] }]);
      const at = "xl/worksheets/sheet1.xml";
      files[at] = (files[at] ?? "").replace(
        "</sheetData>",
        piece.repeat(Math.floor(2_000_000 / piece.length)),
      );
      files["xl/workbook.xml"] = `${files["xl/workbook.xml"] ?? ""}${"<sheet ".repeat(300_000)}`;
      const began = performance.now();
      expect(await problem(zip(files))).toBe("notCsv");
      expect(performance.now() - began).toBeLessThan(3_000);
    },
  );

  it("but colours down to the last row do not (LibreOffice writes that row in every file)", async () => {
    const row =
      '<row r="1048576" ht="12.8"><c r="A1048576" s="1"/><c r="XFD1048576" s="1" /></row>';
    expect(await sheets(withRow(row))).toEqual([["Menu", [[1, ["Rice", "5"]]]]]);
  });

  it("words the file defines itself are neither spelled out nor fetched", async () => {
    const files = parts([{ name: "Menu", rows: [["Rice", 5]] }]);
    const sheet = "xl/worksheets/sheet1.xml";
    const xml = files[sheet] ?? "";
    const head = /^<\?xml[^>]*\?>/.exec(xml)?.[0] ?? "";
    const own = `<!DOCTYPE x [<!ENTITY a "aaaa"><!ENTITY b "&a;&a;"><!ENTITY f SYSTEM "file:///etc/passwd">]>`;
    const row = '<row r="2"><c r="A2" t="inlineStr"><is><t>&b;&f;x</t></is></c></row></sheetData>';
    files[sheet] = `${head}${own}${xml.slice(head.length).replace("</sheetData>", row)}`;
    expect(await sheets(zip(files))).toEqual([
      [
        "Menu",
        [
          [1, ["Rice", "5"]],
          [2, ["&b;&f;x", ""]],
        ],
      ],
    ]);
  });

  it("a zip with two lists of its files is not read by either", async () => {
    const files = parts([{ name: "Menu", rows: [["Rice", 5]] }]);
    const bytes = Buffer.from(zip(files));
    const end = bytes.length - 22;
    const fewer = Buffer.from(bytes);
    fewer.writeUInt16LE(1, end + 10);
    expect(await problem(new Uint8Array(fewer))).toBe("notCsv");
    // The larger kind of list, which a reader goes by when it finds the sign for it.
    const sign = Buffer.alloc(20);
    sign.writeUInt32LE(0x07064b50, 0);
    const larger = Buffer.concat([bytes.subarray(0, end), sign, bytes.subarray(end)]);
    expect(await problem(new Uint8Array(larger))).toBe("notCsv");
  });

  it("one long text in every cell is weighed as often as it is there", async () => {
    const files = parts([{ name: "Menu", rows: [["Rice", 5]] }]);
    const at = "xl/worksheets/sheet1.xml";
    const cells = Array.from({ length: 200 }, (_, i) => {
      const row = String(i + 2);
      return `<row r="${row}"><c r="A${row}" t="s"><v>0</v></c></row>`;
    }).join("");
    files[at] = (files[at] ?? "").replace("</sheetData>", `${cells}</sheetData>`);
    files["xl/sharedStrings.xml"] = `<sst><si><t>${"a".repeat(1_000_000)}</t></si></sst>`;
    files["xl/_rels/workbook.xml.rels"] = (files["xl/_rels/workbook.xml.rels"] ?? "").replace(
      "</Relationships>",
      '<Relationship Id="rId901" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/></Relationships>',
    );
    expect(await problem(zip(files))).toBe("heavy");
  });

  it("one that lies about its size is unpacked no further than it said", async () => {
    const files = parts([{ name: "Menu", rows: [["Rice", 5]] }]);
    const sheet = "xl/worksheets/sheet1.xml";
    files[sheet] = `${files[sheet] ?? ""}${" ".repeat(60_000_000)}`;
    const bomb = zip(files, { "xl/worksheets/sheet1.xml": 1000 });
    const unpacked = countUnpacked();
    expect(await problem(bomb)).toBe("notCsv");
    // A few pieces at most: they come ready before the reader says stop.
    expect(unpacked()).toBeLessThan(1_000_000);
  });
});

describe("which sheet is the list", () => {
  const sheet = (name: string, ...rows: string[][]) => ({
    name,
    records: rows.map((cells, i) => ({ line: i + 1, cells })),
  });
  const notes = sheet("Notes", ["Call the supplier"], ["Order 5 more"]);
  const list = sheet("Menu", ["Item", "Price"], ["Yam", "4"]);

  it("the first with a name and a price, or else the first that can be read", () => {
    expect(bestSheet([notes, list])).toBe(1);
    expect(bestSheet([list, notes])).toBe(0);
    expect(bestSheet([notes])).toBe(0);
    expect(bestSheet([sheet("Titles", ["Item", "Price"]), notes])).toBe(1);
    // A list too long to take is said to be, not passed over for a page of notes.
    const long = sheet(
      "Menu",
      ...Array.from({ length: 2_002 }, (_, i) => [`Item ${String(i)}`, "4"]),
    );
    expect(bestSheet([notes, long])).toBe(1);
    expect(bestSheet([long, list])).toBe(1);
    // None can: its reason is the first one's.
    expect(bestSheet([sheet("Titles", ["Item", "Price"])])).toBe(0);
  });
});
