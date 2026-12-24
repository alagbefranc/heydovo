/**
 * "Add many at once": a CSV file as a table of text, read in the browser. Only this file knows CSV:
 * what the columns mean and which row holds their names is import-sheet.ts's, and an Excel file has
 * its own reader (import-xlsx.ts) that answers the same records. Pure, and it keeps nothing: the
 * bytes and the text are never logged.
 */

/** Enough for a few thousand items with descriptions; it is all held in the page at once. */
export const MAX_BYTES = 3_000_000;

export type ReadProblem =
  | "empty"
  /** An Excel file from before 2007, or a locked one. */
  | "excel"
  | "notCsv"
  | "tooBig"
  /** Over 20 MB, or an Excel file that unpacks to more than a phone can hold. */
  | "heavy"
  | "quote";

/** One row of the file, by its number in a spreadsheet (a cell can hold several lines). */
export interface FileRow {
  line: number;
  cells: string[];
  /** The cells an Excel file holds as a number with three decimals: 1.299 is no thousand there. */
  numbers?: ReadonlySet<string>;
}

export type FileRead =
  { ok: true; records: FileRow[] } | { ok: false; problem: ReadProblem; line?: number };

export const starts = (bytes: Uint8Array, ...magic: number[]): boolean =>
  magic.every((byte, i) => bytes[i] === byte);

/** UTF-16 by its mark (Excel's "Unicode text"), UTF-8, or else an older till's Windows-1252. */
function textOf(bytes: Uint8Array): string {
  if (starts(bytes, 0xff, 0xfe)) return new TextDecoder("utf-16le").decode(bytes);
  if (starts(bytes, 0xfe, 0xff)) return new TextDecoder("utf-16be").decode(bytes);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("windows-1252").decode(bytes);
  }
}

/** A quote opens a field only at its start, so 12" stays 12". `sep` undefined: one column. */
function split(
  text: string,
  sep: string | undefined,
  most = Infinity,
): { records: FileRow[]; open: number | undefined } {
  const records: FileRow[] = [];
  let cells: string[] = [];
  let field = "";
  let isQuoted = false;
  let isFresh = true;
  const endField = (): void => {
    cells.push(field);
    field = "";
    isFresh = true;
  };
  const endRow = (): void => {
    endField();
    records.push({ line: records.length + 1, cells });
    cells = [];
  };
  for (let i = 0; i < text.length && records.length < most; i += 1) {
    const ch = text.charAt(i);
    if (isQuoted) {
      if (ch !== '"') field += ch;
      else if (text[i + 1] === '"') {
        field += '"';
        i += 1;
      } else isQuoted = false;
    } else if (ch === '"' && isFresh) {
      isQuoted = true;
      isFresh = false;
    } else if (ch === sep) endField();
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
      endRow();
    } else {
      field += ch;
      isFresh = false;
    }
  }
  if (isQuoted) return { records, open: records.length + 1 };
  if (records.length < most && (cells.length > 0 || !isFresh)) endRow();
  return { records, open: undefined };
}

export const isBlank = ({ cells }: FileRow): boolean => cells.every((cell) => cell.trim() === "");

/**
 * The separator found in the most rows, then the one that splits the most of them alike (a French
 * price has a comma too, and some programs cut the empty cells off a row's end). Undefined: one
 * column.
 */
function separatorOf(text: string): string | undefined {
  let best: { sep: string; score: number[] } | undefined;
  for (const sep of ["\t", ";", ","]) {
    const rows = split(text, sep, 200).records.filter((row) => !isBlank(row));
    // Nothing but this separator.
    if (rows.length === 0) return sep;
    const widths = rows.map(({ cells }) => cells.length).filter((width) => width > 1);
    if (widths.length < rows.length / 2) continue;
    const alike = Math.max(...widths.map((width) => widths.filter((w) => w === width).length));
    const score = [widths.length, alike];
    const by = score.map((n, i) => n - (best?.score[i] ?? 0)).find((n) => n !== 0) ?? 0;
    if (best === undefined || by > 0) best = { sep, score };
  }
  return best?.sep;
}

export function readCsv(bytes: Uint8Array): FileRead {
  if (bytes.length > MAX_BYTES) return { ok: false, problem: "tooBig" };
  if (starts(bytes, 0xd0, 0xcf, 0x11, 0xe0)) return { ok: false, problem: "excel" };
  let text = textOf(bytes);
  // A PDF, a web page saved as a spreadsheet, a picture.
  if (/^\s*<|^%PDF-/.test(text) || text.includes("\0")) return { ok: false, problem: "notCsv" };
  // Excel's own note of the separator is no row of the sheet.
  const told = /^sep=([;,\t|])(?:\r\n|\r|\n|$)/i.exec(text);
  if (told !== null) text = text.slice(told[0].length);
  const { records, open } = split(text, told?.[1] ?? separatorOf(text));
  if (open !== undefined) return { ok: false, problem: "quote", line: open };
  const filled = records.filter((row) => !isBlank(row));
  return filled.length === 0 ? { ok: false, problem: "empty" } : { ok: true, records: filled };
}
