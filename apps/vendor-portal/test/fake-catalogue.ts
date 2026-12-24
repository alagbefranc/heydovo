import { catalogueQuotesMethods } from "@heydovo/contracts";

import type { ProductRow } from "../src/lib/catalogue";
import type { Answer } from "../src/lib/client";
import { readCsv } from "../src/lib/import-csv";
import type { Item } from "../src/lib/import-items";
import type { Progress } from "../src/lib/import-publish";

/**
 * A small stand-in for catalogue-quotes-service that keeps the rules "Add many at once" stands on
 * (its src/bulk.ts and src/catalogue.ts; test/fake-catalogue.test.ts holds it to them): a file
 * lands whole or not at all, its rows are checked before its key is looked at, a key's first answer
 * is replayed and refused to other rows, an update changes what the file names and clears what it
 * leaves empty, and the list is the newest change first. For the unit tests and the browser suite
 * without a backend (e2e/import.spec.ts); the real one is in e2e-real/import.spec.ts.
 */
export const AT = "0190c5a0-0000-7000-8000-0000000000a1";
export const idOf = (n: number): string => `0190c5a0-0000-7000-8000-${String(n).padStart(12, "0")}`;
export const no = (status: number, code: string): Answer => ({ ok: false, status, code });
/** The connection dropped. */
export const LOST = no(0, "UNAVAILABLE");

/** An item as a plain row of a file makes it. */
export const itemWith = (change: Partial<Item> = {}): Item => ({
  id: 2,
  name: "Rice",
  size: "",
  price: "12.99",
  said: "",
  description: "",
  brand: "",
  tax: "grocery",
  isOut: false,
  is: "",
  isNot: [],
  isShown: false,
  was: "",
  ...change,
});

export interface Held extends ProductRow {
  taxCategory: string;
  category: string;
  description?: string | undefined;
  brand?: string | undefined;
  updatedAt: string;
}
interface RowError {
  row: number;
  field?: string;
  message: string;
}

const REQUIRED = ["name", "category", "priceCents", "taxCategory", "inStock"];
const { listVendorProducts, upsertProduct, bulkUpload } = catalogueQuotesMethods;
const SHAPE = upsertProduct.input.shape as unknown as Record<
  string,
  { safeParse: (value: unknown) => { success: boolean; data?: unknown } }
>;
const isColumn = (name: string): boolean => name in SHAPE && name !== "actor";

/** The rows as their fields, or what is wrong with them, as the service reads a file. */
function readRows(csv: string[][]): { rows: Record<string, unknown>[]; errors: RowError[] } {
  const [names = [], ...body] = csv;
  const errors: RowError[] = [
    ...names
      .filter((field) => !isColumn(field))
      .map((field) => ({ row: 1, field, message: "unknown column" })),
    ...REQUIRED.filter((field) => !names.includes(field)).map((field) => ({
      ...{ row: 1, field, message: "missing column" },
    })),
  ];
  if (errors.length > 0) return { rows: [], errors };
  const rows = body.map((cells, i) => {
    const row = i + 2;
    const fields: Record<string, unknown> = {};
    if (cells.length !== names.length) {
      errors.push({ row, message: "wrong number of columns" });
      return fields;
    }
    names.forEach((field, c) => {
      const text = (cells[c] ?? "").trim();
      const value = /Cents$|Qty$/.test(field)
        ? Number(/^\d{1,9}$/.test(text) ? text : Number.NaN)
        : field === "inStock" || field === "active"
          ? { true: true, false: false }[text]
          : text;
      const isFine = text === "" ? !REQUIRED.includes(field) : SHAPE[field]?.safeParse(value);
      if (isFine === false || (typeof isFine === "object" && !isFine.success))
        errors.push({ row, field, message: "invalid" });
      fields[field] = text === "" ? undefined : value;
    });
    // One the service does not take, for whatever reason it has.
    if (typeof fields["name"] === "string" && fields["name"].includes("refused"))
      errors.push({ row, field: "name", message: "invalid" });
    return fields;
  });
  return { rows, errors };
}

export function service(start: Partial<Held>[] = []) {
  let nextId = 0;
  let clock = 0;
  const now = (): string => {
    clock += 1;
    return new Date(Date.UTC(2026, 11, 1) + clock).toISOString();
  };
  const add = (change: Partial<Held>): Held => {
    nextId += 1;
    return {
      id: idOf(nextId),
      locationId: AT,
      name: "Rice",
      sizeLabel: undefined,
      priceCents: 1299,
      salePriceCents: undefined,
      inStock: true,
      imageKey: undefined,
      active: true,
      taxCategory: "grocery",
      category: "groceries",
      updatedAt: now(),
      ...change,
    };
  };
  const store = {
    rows: start.map(add),
    keyed: new Map<string, { csv: string; body: unknown }>(),
    calls: [] as { method: string; body: Record<string, unknown>; csv?: string[][] }[],
    waits: [] as number[],
    /** Answers a call instead of the service, or after it ("lost": it landed, nobody heard). */
    odd: (_method: string, _n: number): Answer | "lost" | undefined => undefined,
    kept: undefined as Progress | undefined,
    writes: () => store.calls.filter(({ method }) => method === "bulkUpload"),
    /** Somebody changes one, or adds one, by hand. */
    touch: (row: Held | undefined, change: Partial<Held> = {}): void => {
      if (row !== undefined) Object.assign(row, change, { updatedAt: now() });
    },
    add: (change: Partial<Held>): void => void store.rows.push(add(change)),
    door: {
      newKey: () => crypto.randomUUID(),
      wait: (ms: number) => {
        store.waits.push(ms);
        return Promise.resolve();
      },
      post: (path: string, body: unknown): Promise<Answer> => {
        const method = path.slice(path.lastIndexOf("/") + 1);
        const call = { method, body: body as Record<string, unknown> };
        store.calls.push(call);
        const n = store.calls.filter((c) => c.method === method).length;
        const odd = store.odd(method, n);
        if (odd !== undefined && odd !== "lost") return Promise.resolve(odd);
        const answer = answerTo(method, call);
        return Promise.resolve(odd === "lost" ? LOST : answer);
      },
    },
  };
  const ok = (body: unknown): Answer => ({ ok: true, status: 200, body });

  function answerTo(
    method: string,
    call: { body: Record<string, unknown>; csv?: string[][] },
  ): Answer {
    const { body } = call;
    if (method === "listVendorProducts") {
      const { limit, cursor } = body["page"] as { limit: number; cursor?: string };
      const at = body["locationId"];
      const keyOf = (row: Held): string => `${row.updatedAt}|${row.id}`;
      const all = store.rows
        .filter((row) => at === undefined || row.locationId === at)
        .sort((a, b) => (keyOf(a) < keyOf(b) ? 1 : -1))
        .filter((row) => cursor === undefined || keyOf(row) < cursor);
      const last = all[limit - 1];
      // What the contract does not name (a tax type) does not leave the service. Nor does the brand,
      // which it names since D-241 and the service does not answer in this list yet.
      return ok(
        JSON.parse(
          JSON.stringify(
            listVendorProducts.output.parse({
              items: all.slice(0, limit).map(({ id, imageKey: _, brand: _brand, ...row }) => ({
                productId: id,
                ...row,
              })),
              ...(all.length > limit && last !== undefined ? { nextCursor: keyOf(last) } : {}),
            }),
          ),
        ),
      );
    }
    if (method === "getVendorProduct") {
      const row = store.rows.find(({ id }) => id === body["productId"]);
      if (row === undefined) return no(404, "NOT_FOUND");
      const { id, imageKey: _, ...rest } = row;
      return ok({ productId: id, imageKeys: ["k"], ...rest });
    }
    // The contract's own input, with the actor the gateway adds.
    const input = bulkUpload.input.omit({ actor: true }).parse(body);
    const bytes = Uint8Array.from(atob(input.contentBase64), (c) => c.charCodeAt(0));
    const read = readCsv(bytes);
    if (!read.ok) throw new Error(read.problem);
    const csv = read.records.map(({ cells }) => cells);
    call.csv = csv;
    const failed = (errors: RowError[]): Answer =>
      ok({ applied: false, created: 0, updated: 0, errors });

    const { rows, errors } = readRows(csv);
    if (errors.length > 0) return failed(errors);
    const was = store.keyed.get(input.idempotencyKey);
    if (was !== undefined)
      return was.csv === input.contentBase64 ? ok(was.body) : no(409, "IDEMPOTENCY_KEY_REUSED");

    const writes: (() => void)[] = [];
    let created = 0;
    for (const [i, { productId, ...fields }] of rows.entries()) {
      const change = fields as Partial<Held>;
      if (productId === undefined) {
        created += 1;
        writes.push(() => {
          store.add({ ...change, locationId: input.locationId });
        });
        continue;
      }
      const row = store.rows.find(({ id }) => id === productId);
      if (row === undefined) return no(404, "NOT_FOUND");
      if ((row.salePriceCents ?? 0) >= (change.priceCents ?? 0))
        return failed([{ row: i + 2, field: "priceCents", message: "must be above the sale" }]);
      writes.push(() => {
        store.touch(row, change);
      });
    }
    for (const write of writes) write();
    const done = { applied: true, created, updated: rows.length - created, errors: [] };
    store.keyed.set(input.idempotencyKey, { csv: input.contentBase64, body: done });
    return ok(done);
  }
  return store;
}
export type Service = ReturnType<typeof service>;
