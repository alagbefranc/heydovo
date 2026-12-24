import { describe, expect, it } from "vitest";

import { MAX_BYTES, readCsv } from "../src/lib/import-csv";

/**
 * Reading a store's CSV in the browser ("Add many at once"): whatever a till or a spreadsheet
 * writes, as a table of text with each record's row number in the spreadsheet, or a plain reason.
 */
const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);
/** Bytes as an older till writes them: one byte a character. */
const bytes = (text: string): Uint8Array => Uint8Array.from(text, (c) => c.charCodeAt(0));

const table = (input: Uint8Array): string[][] => {
  const read = readCsv(input);
  if (!read.ok) throw new Error(read.problem);
  return read.records.map(({ cells }) => cells);
};
const problem = (input: Uint8Array): unknown => {
  const read = readCsv(input);
  return read.ok ? "none" : { problem: read.problem, line: read.line };
};

describe("the alphabet", () => {
  it("reads UTF-8, with or without a byte-order mark", () => {
    expect(table(utf8("Nom,Prix\nCrème fraîche,4\n"))).toEqual([
      ["Nom", "Prix"],
      ["Crème fraîche", "4"],
    ]);
    expect(table(utf8("\ufeffNom,Prix\n"))[0]).toEqual(["Nom", "Prix"]);
  });

  it("reads the French accents of an older till (Windows-1252)", () => {
    // é = E9, œ = 9C, € = 80, ’ = 92: 80 to 9F are where Windows-1252 and Latin-1 differ.
    expect(table(bytes("Nom,Prix\nB\x9cuf hach\xe9 d\x92ici,8\n"))[1]).toEqual([
      "Bœuf haché d’ici",
      "8",
    ]);
  });

  it("reads Excel's own Unicode text (UTF-16 with its mark, tabs)", () => {
    const text = "Nom\tPrix\nÉpicé ਪੰਜਾਬੀ\t4\n";
    const le = new Uint8Array(2 + text.length * 2);
    le.set([0xff, 0xfe]);
    const view = new DataView(le.buffer);
    for (let i = 0; i < text.length; i += 1) view.setUint16(2 + i * 2, text.charCodeAt(i), true);
    expect(table(le)[1]).toEqual(["Épicé ਪੰਜਾਬੀ", "4"]);
  });
});

describe("the columns", () => {
  it.each([
    [",", "commas"],
    [";", "semicolons"],
    ["\t", "tabs"],
  ])("splits on %j (%s)", (sep) => {
    expect(table(utf8(`Name${sep}Price\nRice${sep}12\nYam${sep}5\n`))).toEqual([
      ["Name", "Price"],
      ["Rice", "12"],
      ["Yam", "5"],
    ]);
  });

  it("is not misled by the commas inside French prices", () => {
    expect(table(utf8("Nom;Prix\nRiz;12,99\nIgname;5,50\nMil;3,25\n"))[1]).toEqual([
      "Riz",
      "12,99",
    ]);
  });

  it("is not misled by the commas inside names", () => {
    expect(table(utf8("Name;Price\nRice, basmati;12\nBeans, red;3\n"))[2]).toEqual([
      "Beans, red",
      "3",
    ]);
  });

  it("takes the separator Excel writes on a first line of its own", () => {
    const read = readCsv(utf8("sep=;\r\nNom;Prix\r\nRiz;12,99\r\n"));
    expect(read).toEqual({
      ok: true,
      records: [
        { line: 1, cells: ["Nom", "Prix"] },
        { line: 2, cells: ["Riz", "12,99"] },
      ],
    });
  });

  it("is not misled by rows cut short after their last cell", () => {
    expect(table(utf8("Nom;Prix;Format\nRiz;12,99\nIgname;5,50;1 lb\nMil;3,25\n"))[1]).toEqual([
      "Riz",
      "12,99",
    ]);
  });

  it("reads one column", () => {
    expect(table(utf8("Name\nRice\nYam\n"))).toEqual([["Name"], ["Rice"], ["Yam"]]);
  });
});

describe("quoted fields", () => {
  it("keeps separators, line breaks and doubled quotes inside them", () => {
    expect(
      table(utf8('Name,About\r\n"Rice, 10 lb","Long grain\r\n""aged"""\r\nYam,x\r\n')),
    ).toEqual([
      ["Name", "About"],
      ["Rice, 10 lb", 'Long grain\r\n"aged"'],
      ["Yam", "x"],
    ]);
  });

  it("keeps an inch mark that is not a quote", () => {
    expect(table(utf8('Name,Price\nPizza 12",9\nPizza 16",12\n'))).toEqual([
      ["Name", "Price"],
      ['Pizza 12"', "9"],
      ['Pizza 16"', "12"],
    ]);
  });

  it("names the row where a quote never closes", () => {
    expect(problem(utf8('Name,Price\nRice,1\n"Yam,2\nBeans,3\n'))).toEqual({
      problem: "quote",
      line: 3,
    });
  });
});

describe("the rows", () => {
  it("counts them as the spreadsheet does, blank ones too, and drops the blank ones", () => {
    const read = readCsv(utf8('Name,Price\n\n"Rice\nlong",1\n,\nYam,2'));
    expect(read).toEqual({
      ok: true,
      records: [
        { line: 1, cells: ["Name", "Price"] },
        { line: 3, cells: ["Rice\nlong", "1"] },
        { line: 5, cells: ["Yam", "2"] },
      ],
    });
  });

  it("reads old Mac line ends", () => {
    expect(table(utf8("Name,Price\rRice,1\r"))).toEqual([
      ["Name", "Price"],
      ["Rice", "1"],
    ]);
  });
});

describe("what it cannot read", () => {
  it("knows an Excel file, whatever it is called", () => {
    expect(problem(Uint8Array.of(0x50, 0x4b, 0x03, 0x04, 0x14))).toEqual({ problem: "excel" });
    expect(problem(Uint8Array.of(0xd0, 0xcf, 0x11, 0xe0, 0xa1))).toEqual({ problem: "excel" });
  });

  it("knows a file that is no text", () => {
    expect(problem(Uint8Array.of(0x25, 0x50, 0x44, 0x46, 0x2d))).toEqual({ problem: "notCsv" });
    expect(problem(Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0, 0, 0x0d))).toEqual({
      problem: "notCsv",
    });
    // Some tills save a web page and call it a spreadsheet.
    expect(problem(utf8("<html><table><tr><td>Rice</td></tr></table></html>"))).toEqual({
      problem: "notCsv",
    });
  });

  it("knows an empty one", () => {
    expect(problem(new Uint8Array())).toEqual({ problem: "empty" });
    expect(problem(utf8("\ufeff \r\n,,\r\n"))).toEqual({ problem: "empty" });
  });

  it("reads no more than its limit", () => {
    expect(problem(new Uint8Array(MAX_BYTES + 1).fill(0x61))).toEqual({ problem: "tooBig" });
  });
});
