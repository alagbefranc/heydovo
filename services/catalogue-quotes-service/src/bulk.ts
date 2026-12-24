import { catalogueQuotesMethods } from "@heydovo/contracts";
import type { z } from "zod";

import { saleProblem, writeProduct } from "./catalogue";
import type { ProductFields, RowProblem } from "./catalogue";
import { AppError } from "./lib/errors";
import { inScope, keyedWrite, mayWrite, ownLocation, vendorActor } from "./deps";
import type { Deps } from "./deps";
import { refuse } from "./refuse";

/**
 * Bulk upload (contract `bulkUpload`, D-028): a CSV file inline, all or nothing. Every row is
 * checked first against the same field rules as `upsertProduct`; any error and nothing is applied,
 * and each error names its row (the header is row 1) and column. Then every row is written in one
 * transaction, as upsertProduct writes one. A row with `productId` updates that product, changing
 * only the columns the file names (a price-only file keeps images, description, sale and the
 * active flag); a new row is active unless the file says otherwise. A row that breaks the sale
 * rules against what the product already holds is found in the transaction: it rolls back and the
 * answer names the row, as any other row error.
 *
 * shortcut: the columns are upsertProduct's field names (the template's columns are [CONFIRM]
 * in the contract), and XLSX is refused: reading it needs a new dependency (owner's OK first).
 */

type M = typeof catalogueQuotesMethods;
type In<K extends keyof M> = z.output<M[K]["input"]>;
type Out<K extends keyof M> = z.input<M[K]["output"]>;
type RowError = Out<"bulkUpload">["errors"][number];

const COLUMNS = [
  "productId",
  "name",
  "description",
  "category",
  "brand",
  "sizeLabel",
  "unit",
  "priceCents",
  "salePriceCents",
  "saleStartsAt",
  "saleEndsAt",
  "taxCategory",
  "inStock",
  "stockQty",
  "active",
] as const;
type Column = (typeof COLUMNS)[number];
const REQUIRED: readonly Column[] = ["name", "category", "priceCents", "taxCategory", "inStock"];
const INTEGERS = new Set<Column>(["priceCents", "salePriceCents", "stockQty"]);
const BOOLEANS = new Set<Column>(["inStock", "active"]);
const MAX_ROWS = 2_000;
const MAX_ERRORS = 500;

/** RFC 4180 CSV: quoted fields, doubled quotes, separators and newlines inside quotes, CRLF. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let i = 0;
  const body = text.startsWith("﻿") ? text.slice(1) : text;
  while (i < body.length) {
    const ch = body[i] ?? "";
    if (quoted) {
      if (ch === '"' && body[i + 1] === '"') {
        field += '"';
        i += 2;
        continue;
      }
      if (ch === '"') quoted = false;
      else field += ch;
      i += 1;
      continue;
    }
    if (ch === '"' && field === "") quoted = true;
    else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && body[i + 1] === "\n") i += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += ch;
    i += 1;
  }
  if (quoted) throw new Error("unclosed quote");
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => !(r.length === 1 && r[0] === ""));
}

function decode(contentBase64: string): string {
  try {
    const binary = atob(contentBase64);
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    throw refuse("VALIDATION_FAILED");
  }
}

const shape = catalogueQuotesMethods.upsertProduct.input.shape;

/** One cell as its field's value, or undefined when the cell is empty; throws when invalid. */
function cell(column: Column, raw: string): unknown {
  const value = raw.trim();
  if (value === "") return undefined;
  let typed: unknown = value;
  if (INTEGERS.has(column)) typed = /^\d{1,9}$/.test(value) ? Number(value) : Number.NaN;
  if (BOOLEANS.has(column)) typed = value === "true" ? true : value === "false" ? false : value;
  const parsed = shape[column].safeParse(typed);
  if (!parsed.success) throw new Error("invalid");
  return parsed.data;
}

const failed = (errors: RowError[]): Out<"bulkUpload"> => ({
  applied: false,
  created: 0,
  updated: 0,
  errors: errors.slice(0, MAX_ERRORS),
});

/** The rows as upsertProduct fields, or the row errors. */
function readRows(
  text: string,
  locationId: string,
): { rows: ProductFields[]; errors: RowError[]; named: ReadonlySet<string> } {
  let table: string[][];
  try {
    table = parseCsv(text);
  } catch {
    return {
      rows: [],
      errors: [{ row: 1, message: "the file is not valid CSV" }],
      named: new Set(),
    };
  }
  const header = (table[0] ?? []).map((h) => h.trim());
  const errors: RowError[] = [];
  for (const name of header) {
    if (!(COLUMNS as readonly string[]).includes(name)) {
      errors.push({ row: 1, field: name.slice(0, 60), message: "unknown column" });
    }
  }
  for (const name of REQUIRED) {
    if (!header.includes(name)) errors.push({ row: 1, field: name, message: "missing column" });
  }
  const named = new Set(header);
  if (errors.length > 0) return { rows: [], errors, named };
  const body = table.slice(1);
  if (body.length === 0) return { rows: [], errors: [{ row: 1, message: "no rows" }], named };
  if (body.length > MAX_ROWS) {
    return { rows: [], errors: [{ row: 1, message: "too many rows" }], named };
  }
  const rows: ProductFields[] = [];
  body.forEach((cells, index) => {
    const row = index + 2;
    if (cells.length !== header.length) {
      errors.push({ row, message: "wrong number of columns" });
      return;
    }
    const fields: Record<string, unknown> = { locationId };
    header.forEach((name, c) => {
      const column = name as Column;
      try {
        const value = cell(column, cells[c] ?? "");
        if (value !== undefined) fields[column] = value;
        else if (REQUIRED.includes(column)) throw new Error("invalid");
      } catch {
        errors.push({ row, field: column, message: "invalid" });
      }
    });
    const price = fields["priceCents"];
    const sale = fields["salePriceCents"];
    if (typeof price === "number" && typeof sale === "number" && sale >= price) {
      errors.push({ row, field: "salePriceCents", message: "must be below the price" });
    }
    const at = (name: string) =>
      typeof fields[name] === "string" ? new Date(fields[name]) : undefined;
    const window = saleProblem({
      priceCents: Number.MAX_SAFE_INTEGER,
      saleStartsAt: at("saleStartsAt"),
      saleEndsAt: at("saleEndsAt"),
    });
    if (window !== undefined) errors.push({ row, ...window });
    rows.push(fields as ProductFields);
  });
  return { rows, errors, named };
}

/** A row refused by the shared write (the sale rules, a held word): thrown to roll the file back. */
class RowRefused extends Error {
  constructor(readonly error: RowError) {
    super("row refused");
  }
}

export async function bulkUpload(
  deps: Deps,
  input: In<"bulkUpload">,
  correlationId: string,
): Promise<Out<"bulkUpload">> {
  mayWrite(input.actor, ["owner", "manager"]);
  if (input.format !== "csv") throw refuse("VALIDATION_FAILED");
  if (!inScope(input.actor, input.locationId)) throw refuse("NOT_FOUND");
  const { rows, errors, named } = readRows(decode(input.contentBase64), input.locationId);
  if (errors.length > 0) return failed(errors);
  try {
    return await keyedWrite(deps, {
      actor: vendorActor(input.actor),
      method: "bulkUpload",
      input,
      prepare: () => ownLocation(deps, input.actor, input.locationId, correlationId),
      work: async (tx) => {
        // All of them at once and in one order (PRODUCTS_LOCK_SQL), not in the file's: another file
        // or an import that changes the same products waits its turn instead of blocking this one.
        const ids = rows.flatMap((row) => row.productId ?? []);
        if (ids.length > 0) await tx.products(ids, true);
        let created = 0;
        let updated = 0;
        for (const [index, fields] of rows.entries()) {
          let out: { created: boolean };
          try {
            out = await writeProduct(
              deps,
              tx,
              input.actor,
              fields,
              correlationId,
              `${input.idempotencyKey}:${index}`,
              { named },
            );
          } catch (error) {
            // The file cannot say a word is a mistake: that is said of one item, on its own page.
            if (error instanceof AppError && error.code === "RESTRICTED_ITEM") {
              const message = "holds a word for age-restricted goods";
              throw new RowRefused({ row: index + 2, field: "name", message });
            }
            if (error instanceof AppError && error.details !== undefined) {
              throw new RowRefused({ row: index + 2, ...(error.details as RowProblem) });
            }
            throw error;
          }
          if (out.created) created += 1;
          else updated += 1;
        }
        return { applied: true, created, updated, errors: [] };
      },
    });
  } catch (error) {
    // Rolled back and nothing recorded under the key: the corrected file may reuse it.
    if (error instanceof RowRefused) return failed([error.error]);
    throw error;
  }
}
