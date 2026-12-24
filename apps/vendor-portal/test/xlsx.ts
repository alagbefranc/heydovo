import { crc32, deflateRawSync } from "node:zlib";

/**
 * An Excel workbook as bytes, for the tests: the few parts every spreadsheet program writes, zipped.
 * A cell is a text, a number, a yes or no, or one of the shapes below; null is no cell.
 */
export type Cell =
  | string
  | number
  | boolean
  | null
  /** A day, as Excel keeps it: days since 1900 with a date's format. */
  | { day: number }
  /** A formula and what it last came to; without one, a program wrote it and never worked it out. */
  | { formula: string; value?: number }
  | { error: string };
export interface TestSheet {
  name: string;
  /** By row number, from 1. */
  rows: Readonly<Record<number, readonly Cell[]>> | readonly (readonly Cell[])[];
  isHidden?: boolean;
}

const NS = "http://schemas.openxmlformats.org";
const MAIN = `${NS}/spreadsheetml/2006/main`;
const REL = `${NS}/officeDocument/2006/relationships`;
const xml = (body: string): string =>
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n${body}`;
const safe = (text: string): string =>
  text.replace(/[&<"]/g, (sign) => `&#${String(sign.charCodeAt(0))};`);

const letters = (at: number): string =>
  (at >= 26 ? letters(Math.floor(at / 26) - 1) : "") + String.fromCharCode(65 + (at % 26));

function cellXml(cell: Cell, ref: string): string {
  if (cell === null) return "";
  if (typeof cell === "string")
    return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${safe(cell)}</t></is></c>`;
  if (typeof cell === "number") return `<c r="${ref}"><v>${String(cell)}</v></c>`;
  if (typeof cell === "boolean") return `<c r="${ref}" t="b"><v>${cell ? "1" : "0"}</v></c>`;
  if ("day" in cell) return `<c r="${ref}" s="1"><v>${String(cell.day)}</v></c>`;
  if ("error" in cell) return `<c r="${ref}" t="e"><v>${safe(cell.error)}</v></c>`;
  const value = cell.value === undefined ? "" : `<v>${String(cell.value)}</v>`;
  return `<c r="${ref}"><f>${safe(cell.formula)}</f>${value}</c>`;
}

function sheetXml({ rows }: TestSheet): string {
  const numbered = Array.isArray(rows)
    ? (rows as readonly (readonly Cell[])[]).map((cells, i) => [i + 1, cells] as const)
    : Object.entries(rows as Record<string, readonly Cell[]>).map(
        ([n, cells]) => [Number(n), cells] as const,
      );
  const body = numbered
    .map(([n, cells]) => {
      const made = cells.map((cell, i) => cellXml(cell, `${letters(i)}${String(n)}`)).join("");
      return `<row r="${String(n)}">${made}</row>`;
    })
    .join("");
  return xml(`<worksheet xmlns="${MAIN}"><sheetData>${body}</sheetData></worksheet>`);
}

/** Files as one zip. `declare`: what the zip says a file unpacks to, when that is not the truth. */
export function zip(
  files: Readonly<Record<string, string>>,
  declare: Readonly<Record<string, number>> = {},
): Uint8Array<ArrayBuffer> {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text);
    const packed = deflateRawSync(data);
    const named = Buffer.from(name);
    const about = Buffer.alloc(26);
    about.writeUInt16LE(20, 0);
    about.writeUInt16LE(8, 4);
    about.writeUInt32LE(crc32(data), 10);
    about.writeUInt32LE(packed.length, 14);
    about.writeUInt32LE(declare[name] ?? data.length, 18);
    about.writeUInt16LE(named.length, 22);
    const local = Buffer.concat([Buffer.from("PK\u0003\u0004", "latin1"), about, named, packed]);
    const end = Buffer.alloc(14);
    end.writeUInt32LE(offset, 10);
    const made = Buffer.from([20, 0]);
    central.push(Buffer.concat([Buffer.from("PK\u0001\u0002", "latin1"), made, about, end, named]));
    locals.push(local);
    offset += local.length;
  }
  const list = Buffer.concat(central);
  const last = Buffer.alloc(18);
  last.writeUInt16LE(central.length, 4);
  last.writeUInt16LE(central.length, 6);
  last.writeUInt32LE(list.length, 8);
  last.writeUInt32LE(offset, 12);
  return new Uint8Array(
    Buffer.concat([...locals, list, Buffer.from("PK\u0005\u0006", "latin1"), last]),
  );
}

/** The parts of a workbook, by their names in the zip. */
export function parts(sheets: readonly TestSheet[]): Record<string, string> {
  const link = (id: string, type: string, target: string): string =>
    `<Relationship Id="${id}" Type="${REL}/${type}" Target="${target}"/>`;
  const links = (body: string): string =>
    xml(`<Relationships xmlns="${NS}/package/2006/relationships">${body}</Relationships>`);
  const type = (part: string, kind: string): string =>
    `<Override PartName="${part}" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.${kind}+xml"/>`;
  const at = (i: number): string => `worksheets/sheet${String(i + 1)}.xml`;
  const files: Record<string, string> = {
    "[Content_Types].xml": xml(
      `<Types xmlns="${NS}/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${type("/xl/workbook.xml", "sheet.main")}${type("/xl/styles.xml", "styles")}${sheets.map((_, i) => type(`/xl/${at(i)}`, "worksheet")).join("")}</Types>`,
    ),
    "_rels/.rels": links(link("rId1", "officeDocument", "xl/workbook.xml")),
    "xl/workbook.xml": xml(
      `<workbook xmlns="${MAIN}" xmlns:r="${REL}"><sheets>${sheets
        .map(
          ({ name, isHidden }, i) =>
            `<sheet name="${safe(name)}" sheetId="${String(i + 1)}"${isHidden === true ? ' state="hidden"' : ""} r:id="rId${String(i + 1)}"/>`,
        )
        .join("")}</sheets></workbook>`,
    ),
    "xl/_rels/workbook.xml.rels": links(
      sheets.map((_, i) => link(`rId${String(i + 1)}`, "worksheet", at(i))).join("") +
        link("rId900", "styles", "styles.xml"),
    ),
    "xl/styles.xml": xml(
      `<styleSheet xmlns="${MAIN}"><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="14" applyNumberFormat="1"/></cellXfs></styleSheet>`,
    ),
  };
  sheets.forEach((sheet, i) => {
    files[`xl/${at(i)}`] = sheetXml(sheet);
  });
  return files;
}

export const xlsx = (...sheets: TestSheet[]): Uint8Array<ArrayBuffer> => zip(parts(sheets));
