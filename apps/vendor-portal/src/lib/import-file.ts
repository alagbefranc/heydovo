/**
 * "Add many at once": the file a store chose, whichever kind it is, by what is in it and not by its
 * name. What reads Excel (and the package it needs) is loaded only once somebody brings such a file.
 */
import { type FileRow, type ReadProblem, readCsv, starts } from "./import-csv";

/** One sheet of a file; a CSV is one without a name. */
export interface FileSheet {
  name: string;
  records: FileRow[];
}

export type SheetsRead =
  { ok: true; sheets: FileSheet[] } | { ok: false; problem: ReadProblem; line?: number };

/** The most of any kind. An Excel file can hold pictures of the items, which are not unpacked. */
export const MOST_BYTES = 20_000_000;

export async function readFile(bytes: Uint8Array): Promise<SheetsRead> {
  if (bytes.length > MOST_BYTES) return { ok: false, problem: "heavy" };
  // A zip, which an Excel file is since 2007.
  if (starts(bytes, 0x50, 0x4b, 0x03, 0x04)) {
    const { readXlsx } = await import("./import-xlsx");
    return readXlsx(bytes);
  }
  const read = readCsv(bytes);
  return read.ok ? { ok: true, sheets: [{ name: "", records: read.records }] } : read;
}
