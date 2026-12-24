/**
 * "Add many at once": an Excel file's sheets as rows of text, read in the browser and never sent
 * anywhere as a file. read-excel-file reads it; this file decides what may reach it. A workbook is
 * a zip of XML somebody else made: it is measured first, so a small file that unpacks to a huge one,
 * or one cell at the far end of a sheet, never fills a phone's memory. What the package could read
 * otherwise than this file does, and no spreadsheet program writes, is refused. Nothing in it is
 * run: a formula is the value it last came to.
 */
import readXlsxFile from "read-excel-file/universal-single-thread";

import { type FileRow, isBlank } from "./import-csv";
import type { SheetsRead } from "./import-file";

/** What a file's XML, and then its cells' text, may come to: far more than 2,000 items. */
const MAX_UNPACKED = 40_000_000;
/** The cells of all its sheets, with the empty ones up to the last filled row and column of each. */
const MAX_CELLS = 2_000_000;
/** The last row a sheet has. */
const LAST_ROW = 1_048_576;

/** One file in the zip. */
interface Part {
  name: string;
  packed: Uint8Array<ArrayBuffer>;
  /** What the zip says it unpacks to: the package makes room for that much and no more. */
  size: number;
  isPacked: boolean;
}

/**
 * The XML files in the zip, by the list at its end, what the package goes by too. It throws for
 * bytes that are no zip, and for a zip with a second list: the package may go by that one.
 */
function partsOf(bytes: Uint8Array<ArrayBuffer>): Part[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = bytes.length - 22;
  while (view.getUint32(end, true) !== 0x06054b50) end -= 1;
  const files = view.getUint16(end + 8, true);
  const hasLargerList = end >= 20 && view.getUint32(end - 20, true) === 0x07064b50;
  if (files !== view.getUint16(end + 10, true) || hasLargerList) throw new Error("two lists");
  const parts: Part[] = [];
  let at = view.getUint32(end + 16, true);
  for (let left = files; left > 0; left -= 1) {
    if (view.getUint32(at, true) !== 0x02014b50) throw new Error("not a zip");
    const length = view.getUint16(at + 28, true);
    const name = new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + length));
    const local = view.getUint32(at + 42, true);
    const from = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
    const packed = bytes.subarray(from, from + view.getUint32(at + 20, true));
    const isPacked = view.getUint16(at + 10, true) !== 0;
    // Pictures and printer settings are never unpacked.
    if (/\.xml(?:\.rels)?$/.test(name))
      parts.push({
        ...{ name, packed, isPacked },
        size: isPacked ? view.getUint32(at + 24, true) : packed.length,
      });
    at += 46 + length + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
  }
  return parts;
}

/** A part's text. It throws for one that unpacks to more than the zip said. */
async function textOf({ packed, size, isPacked }: Part): Promise<string> {
  if (!isPacked) return new TextDecoder().decode(packed);
  const decoder = new TextDecoder();
  const stream = new Blob([packed]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  const reader = stream.getReader();
  let text = "";
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    length += value.length;
    if (length > size) {
      await reader.cancel();
      throw new Error("more than it said");
    }
    text += decoder.decode(value, { stream: true });
  }
}

/** The rest of a tag as programs write it: what it says, each once, and whether it ends there. */
const REST = /((?:\s+[\w:.-]+=(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>/y;

/**
 * The tags `opens` finds, in order, with what each says by its name without a prefix. It looks
 * wherever a tag could start, inside a comment too, so it sees every one the package sees. It
 * throws for a tag no program writes, which the package might read otherwise.
 */
function* tagsOf(
  xml: string,
  opens: RegExp,
): Generator<{ tag: string; says: ReadonlyMap<string, string>; isEmpty: boolean }> {
  for (const open of xml.matchAll(opens)) {
    REST.lastIndex = open.index + open[0].length;
    const rest = REST.exec(xml);
    if (rest === null) throw new Error("no such tag");
    const says = new Map<string, string>();
    for (const [, name = "", , value = ""] of (rest[1] ?? "").matchAll(
      /([^\s=]+)=(["'])(.*?)\2/gs,
    )) {
      const plain = name.slice(name.lastIndexOf(":") + 1);
      if (says.has(plain)) says.set(plain, `${says.get(plain) ?? ""} ${value}`);
      else says.set(plain, value);
    }
    const isEmpty = rest[2] !== "" || xml.startsWith("</", REST.lastIndex);
    yield { tag: open[1] ?? "", says, isEmpty };
  }
}

/** "A" is 1, "AA" is 27. */
function columnOf(letters: string): number {
  let column = 0;
  for (let i = 0; i < letters.length; i++) column = column * 26 + letters.charCodeAt(i) - 64;
  return column;
}

/** The place after `last`: the next one, or the one it says, which comes after it too. */
function placeOf(said: number | undefined, last: number): number {
  const place = said ?? last + 1;
  if (place <= last || place > LAST_ROW) throw new Error("no such place");
  return place;
}

/**
 * The cells reading a sheet makes room for: every one up to its last filled row and column. A row
 * or a cell that does not say its place is the next one, as in the package. 0 for no sheet.
 */
function roomOf(xml: string): number {
  let isSheet = false;
  let [row, column, rows, columns] = [0, 0, 0, 0];
  /** The row said its number, or one of its cells did. */
  let isPlaced = false;
  const opens = /<(?:[^\s<>/:]*:)*(sheetData|row|c)(?=[\s/>])/g;
  for (const { tag, says, isEmpty } of tagsOf(xml, opens)) {
    const place = says.get("r");
    if (tag === "sheetData") isSheet = true;
    else if (!isSheet) continue;
    else if (tag === "row") {
      if (place !== undefined && !/^[1-9]\d{0,6}$/.test(place)) throw new Error("no such row");
      isPlaced = place !== undefined;
      row = placeOf(isPlaced ? Number(place) : undefined, row);
      column = 0;
    } else {
      const [, letters, number] = /^([A-Z]{1,3})([1-9]\d{0,6})$/.exec(place ?? "") ?? [];
      if (place !== undefined && letters === undefined) throw new Error("no such cell");
      if (number !== undefined && Number(number) !== row) {
        if (isPlaced) throw new Error("another row's cell");
        row = placeOf(Number(number), row - 1);
      }
      if (number !== undefined) isPlaced = true;
      column = placeOf(letters === undefined ? undefined : columnOf(letters), column);
      if (isEmpty) continue;
      rows = row;
      columns = Math.max(columns, column);
    }
  }
  return rows * columns;
}

/** For each sheet, in the workbook's order, whether it is hidden. */
const hiddenOf = (xml: string): boolean[] =>
  [...tagsOf(xml, /<(?:[^\s<>/:]*:)*(sheet)(?=[\s/>])/g)].map(({ says }) =>
    /^(?:hidden|veryHidden)$/.test(says.get("state") ?? ""),
  );

/** A number as Excel keeps it: 15 digits, without what a computer adds behind them. */
const numberText = (value: number): string => String(Number(value.toPrecision(15)));

function cellOf(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number") return numberText(value);
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  return value instanceof Date && !Number.isNaN(value.getTime())
    ? value.toISOString().slice(0, 10)
    : "";
}

function rowOf(values: readonly unknown[], at: number): FileRow {
  const numbers = values
    .filter((value) => typeof value === "number")
    .map(numberText)
    .filter((text) => /^\d+\.\d{3,}$/.test(text));
  return {
    line: at + 1,
    cells: values.map(cellOf),
    ...(numbers.length === 0 ? {} : { numbers: new Set(numbers) }),
  };
}

export async function readXlsx(given: Uint8Array): Promise<SheetsRead> {
  const bytes = new Uint8Array(given);
  try {
    const parts = partsOf(bytes);
    if (parts.reduce((sum, { size }) => sum + size, 0) > MAX_UNPACKED)
      return { ok: false, problem: "heavy" };
    let room = 0;
    let hidden: boolean[] = [];
    for (const part of parts) {
      const xml = await textOf(part);
      room += roomOf(xml);
      if (room > MAX_CELLS) return { ok: false, problem: "heavy" };
      if (part.name === "xl/workbook.xml") hidden = hiddenOf(xml);
    }
    const read = await readXlsxFile(bytes, { trim: false });
    const isKnown = hidden.length === read.length;
    // A chart can be a sheet of its own: the package gives it without rows, whatever its types say.
    const lists = read.flatMap(({ sheet, data }, i) =>
      Array.isArray(data) ? [{ sheet, data, isHidden: isKnown && hidden[i] === true }] : [],
    );
    // One long text can be in a million cells.
    let length = 0;
    for (const { data } of lists)
      for (const value of data.flat()) if (typeof value === "string") length += value.length;
    if (length > MAX_UNPACKED) return { ok: false, problem: "heavy" };
    const seen = lists.filter(({ isHidden }) => !isHidden);
    const sheets = (seen.length === 0 ? lists : seen)
      .map(({ sheet, data }) => ({
        name: sheet,
        records: data.map(rowOf).filter((row) => !isBlank(row)),
      }))
      .filter(({ records }) => records.length > 0);
    return sheets.length === 0 ? { ok: false, problem: "empty" } : { ok: true, sheets };
  } catch {
    // No zip, no workbook, or a broken one.
    return { ok: false, problem: "notCsv" };
  }
}
