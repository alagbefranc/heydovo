/**
 * "Add many at once": the table a file reader made (import-file.ts), as named columns over the
 * store's items, and what each column is. A guess from the English and French names tills and
 * spreadsheets use; the store confirms every one. Pure but for the choice kept on this device.
 */
import type { FileRow } from "./import-csv";
import type { FileSheet } from "./import-file";

/** A file's items: enough for most stores, and few enough to check and save in one sitting. */
export const MAX_ROWS = 2_000;
export const MAX_COLUMNS = 100;

export type SheetProblem = "empty" | "tooManyRows" | "tooManyColumns";

export interface Sheet {
  /** Their names; empty for one the file does not name. */
  columns: string[];
  rows: FileRow[];
  /** The first row was taken for their names, though it says nothing this page knows. */
  isSupposed?: true;
}

/** What a column can be. Nothing here is a tax, an allergen or an age limit: those are asked. */
export const FIELDS = ["name", "price", "size", "description", "brand"] as const;
export type Field = (typeof FIELDS)[number];
export type Choice = Field | "none";

/** The names each one goes by, the surest first; without accents, signs or capitals. */
const NAMES: Readonly<Record<Field, readonly string[]>> = {
  name: [
    ...["item name", "product name", "nom du produit", "nom de l article", "nom du plat"],
    ...["name", "nom", "item", "product", "produit", "article", "dish", "dish name", "plat"],
    ...["menu item", "title", "titre", "designation", "libelle", "description"],
  ],
  price: [
    ...["price", "prix", "retail price", "regular price", "selling price", "unit price"],
    ...["prix de vente", "prix regulier", "prix unitaire", "prix de detail", "item price"],
    ...["variant price", "default price"],
  ],
  size: [
    ...["size", "format", "taille", "grandeur", "package size", "pack size", "unit size"],
    ...["weight", "poids", "volume", "contenance", "variation name", "variation"],
  ],
  description: ["description", "product description", "item description", "details"],
  brand: ["brand", "marque", "brand name", "nom de la marque"],
};

const plain = (name: string): string =>
  name
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\b(?:cad|cdn)\b/g, "")
    .trim();

/** What each column is, by its name alone; each thing at most once, "none" for the rest. */
export function guess(columns: readonly string[]): Choice[] {
  const names = columns.map(plain);
  const choices: Choice[] = columns.map(() => "none");
  for (const field of FIELDS) {
    const at = NAMES[field]
      .map((name) => names.findIndex((had, i) => had === name && choices[i] === "none"))
      .find((i) => i >= 0);
    if (at !== undefined) choices[at] = field;
  }
  return choices;
}

const isNumber = (cell: string): boolean => /^[\s$]*\d[\d\s.,]*[\s$]*$/.test(cell);

/**
 * The row that names the columns: the first with a name this page knows, under whatever title lines
 * a till writes, or else a first row without a number over rows that have one, which can be an item
 * without a price as well: the store says. Undefined: there is none, and the first row is an item.
 */
function headerAt(records: readonly FileRow[]): { at: number; isSupposed?: true } | undefined {
  const known = records
    .slice(0, 10)
    .findIndex(
      ({ cells }) => !cells.some(isNumber) && guess(cells).some((choice) => choice !== "none"),
    );
  if (known >= 0) return { at: known };
  const [first, ...rest] = records;
  const isNamed =
    first !== undefined &&
    !first.cells.some(isNumber) &&
    rest.some(({ cells }) => cells.some(isNumber));
  return isNamed ? { at: 0, isSupposed: true } : undefined;
}

export function sheetOf(
  records: readonly FileRow[],
  { isFirstItem = false }: { /** The store says no row holds names. */ isFirstItem?: boolean } = {},
): { ok: true; sheet: Sheet } | { ok: false; problem: SheetProblem } {
  const header = isFirstItem ? undefined : headerAt(records);
  const names = header === undefined ? [] : (records[header.at]?.cells ?? []);
  const items = records.slice(header === undefined ? 0 : header.at + 1);
  if (items.length === 0) return { ok: false, problem: "empty" };
  if (items.length > MAX_ROWS) return { ok: false, problem: "tooManyRows" };
  const filled = new Set<number>();
  for (const { cells } of items)
    cells.forEach((cell, i) => {
      if (cell.trim() !== "") filled.add(i);
    });
  const kept = [...filled].sort((a, b) => a - b);
  if (kept.length > MAX_COLUMNS) return { ok: false, problem: "tooManyColumns" };
  return {
    ok: true,
    sheet: {
      columns: kept.map((i) => (names[i] ?? "").trim()),
      rows: items.map((row) => ({ ...row, cells: kept.map((i) => row.cells[i] ?? "") })),
      ...(header?.isSupposed === true ? { isSupposed: true } : {}),
    },
  };
}

/**
 * The sheet of a file to start from: the first with a name and a price by its columns' names, or
 * else one that is too long (its list is there, and the store is told), or the first with rows. The
 * store can choose another.
 */
export function bestSheet(sheets: readonly FileSheet[]): number {
  const tried = sheets.map(({ records }) => sheetOf(records));
  const isList = (columns: readonly string[]): boolean => {
    const choices = guess(columns);
    return choices.includes("name") && choices.includes("price");
  };
  const at = [
    tried.findIndex((came) => came.ok && isList(came.sheet.columns)),
    tried.findIndex((came) => !came.ok && came.problem !== "empty"),
    tried.findIndex((came) => came.ok),
  ];
  return at.find((i) => i >= 0) ?? 0;
}

/** The sheets the store can choose from, by their place: not one without an item. */
export const listSheets = (sheets: readonly FileSheet[]): number[] =>
  sheets.flatMap(({ records }, i) => {
    const came = sheetOf(records);
    return came.ok || came.problem !== "empty" ? [i] : [];
  });

/** Three rows to know the columns by: the fullest near the top, as they stand in the file. */
export function examplesOf({ rows }: Sheet): FileRow[] {
  const filled = ({ cells }: FileRow): number => cells.filter((cell) => cell.trim() !== "").length;
  return rows
    .slice(0, 50)
    .sort((a, b) => filled(b) - filled(a))
    .slice(0, 3)
    .sort((a, b) => a.line - b.line);
}

// --- The choice kept on this device --------------------------------------------------------------

const KEY = "vp-import-columns";
/** A store has a till and a spreadsheet or two. */
const KEPT = 8;

/**
 * The columns' names as a digest: a first row taken for names by mistake is an item, and nothing of
 * an item is kept on the device. Undefined for columns without names: they say nothing about the
 * next file.
 */
async function digestOf(columns: readonly string[]): Promise<string | undefined> {
  if (columns.every((name) => name === "")) return undefined;
  const bytes = new TextEncoder().encode(JSON.stringify(columns));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes), 0, 8);
  return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function readKept(storage: Pick<Storage, "getItem">): [string, Choice[]][] {
  const kept: unknown = JSON.parse(storage.getItem(KEY) ?? "[]");
  if (!Array.isArray(kept)) return [];
  return (kept as unknown[]).filter(
    (one): one is [string, Choice[]] =>
      Array.isArray(one) &&
      typeof one[0] === "string" &&
      Array.isArray(one[1]) &&
      one[1].every((choice) => choice === "none" || FIELDS.includes(choice as Field)),
  );
}

export async function recallChoices(
  storage: Pick<Storage, "getItem">,
  columns: readonly string[],
): Promise<Choice[] | undefined> {
  try {
    const digest = await digestOf(columns);
    const found = readKept(storage).find(([key]) => key === digest)?.[1];
    return found?.length === columns.length ? found : undefined;
  } catch {
    return undefined;
  }
}

/** What the store chose last for a file with these columns, or else a guess. */
export const choicesFor = async (
  storage: Pick<Storage, "getItem">,
  columns: readonly string[],
): Promise<Choice[]> => (await recallChoices(storage, columns)) ?? guess(columns);

export async function rememberChoices(
  storage: Pick<Storage, "getItem" | "setItem">,
  columns: readonly string[],
  choices: readonly Choice[],
): Promise<void> {
  try {
    const digest = await digestOf(columns);
    if (digest === undefined) return;
    const others = readKept(storage).filter(([key]) => key !== digest);
    storage.setItem(KEY, JSON.stringify([[digest, choices], ...others].slice(0, KEPT)));
  } catch {
    // Not kept: the next file starts from the guess.
  }
}
