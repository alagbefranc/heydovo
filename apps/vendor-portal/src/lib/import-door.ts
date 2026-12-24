/**
 * "Add many at once": the way to catalogue-quotes-service. A call is asked again when its answer
 * never came, as it was and under the same key, so the service does it once; and the store's own
 * list, read whole and then only as far as it changed. Pure but for the door it is given
 * (test/import-door.test.ts).
 */
import { type ProductRow, path, readProducts } from "./catalogue";
import type { Answer } from "./client";

/** The way to the service, and to a later moment. */
export interface Door {
  post: (path: string, body: unknown) => Promise<Answer>;
  newKey: () => string;
  wait: (ms: number) => Promise<void>;
}

export type Stop =
  /** The session is over. */
  | { kind: "ended" }
  | { kind: "stopped"; code: string; /** It may have landed. */ isUnsure: boolean };
export type Came<T> = { kind: "read"; value: T } | Stop;

/** Calls are counted a minute (here and at the gateway): this many waits outlast it. */
const WAITS = 8;
const WAIT_MS = 20_000;
/** An answer that never came is asked for again, soon and then a little later. */
const AGAIN_MS = [1_500, 5_000];

/**
 * One call, tried again as it is. Only for a read, or a write that carries its idempotency key: the
 * service answers the second one with what the first one did.
 */
export async function ask<T>(
  door: Door,
  method: string,
  body: object,
  parse: (answer: unknown) => T | undefined,
): Promise<Came<T>> {
  let isUnheard = false;
  for (let waited = 0, tries = 0; ;) {
    const answer = await door.post(path(method), body);
    const value = answer.ok ? parse(answer.body) : undefined;
    if (value !== undefined) return { kind: "read", value };
    if (!answer.ok) {
      if (answer.status === 401) return { kind: "ended" };
      if (answer.code === "RATE_LIMITED" && waited < WAITS) {
        waited += 1;
        await door.wait(WAIT_MS);
        continue;
      }
      if (answer.status !== 0 && answer.status < 500)
        return { kind: "stopped", code: answer.code, isUnsure: isUnheard };
    }
    isUnheard = true;
    const again = AGAIN_MS[tries];
    if (again === undefined) return { kind: "stopped", code: "UNAVAILABLE", isUnsure: true };
    tries += 1;
    await door.wait(again);
  }
}

/** A page of the store's list, with when each one last changed. */
function readListed(
  answer: unknown,
): { rows: { row: ProductRow; at: unknown }[]; nextCursor: string | undefined } | undefined {
  const page = readProducts(answer);
  if (page === undefined) return undefined;
  const { items } = answer as { items: { updatedAt?: unknown }[] };
  return {
    rows: page.items.map((row, i) => ({ row, at: items[i]?.updatedAt })),
    nextCursor: page.nextCursor,
  };
}

/**
 * Everything the store sells at one location; and, each time it is asked again, what changed since.
 * The list is the newest change first, so past a page where nothing did, the rest is as it was.
 */
export function listOf(door: Door, locationId: string): () => Promise<Came<ProductRow[]>> {
  const known = new Map<string, { row: ProductRow; at: unknown }>();
  let isWhole = false;
  /** Answers how many pages it took, or the stop. */
  const pass = async (): Promise<number | Stop> => {
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await ask(
        door,
        "listVendorProducts",
        { locationId, page: { limit: 50, ...(cursor === undefined ? {} : { cursor }) } },
        readListed,
      );
      if (page.kind !== "read") return page;
      pages += 1;
      const { rows, nextCursor } = page.value;
      const isOld = rows.every(({ row, at }) => at !== undefined && known.get(row.id)?.at === at);
      for (const one of rows) known.set(one.row.id, one);
      if (isWhole && isOld) break;
      cursor = nextCursor;
    } while (cursor !== undefined);
    isWhole = true;
    return pages;
  };
  return async () => {
    const isFirst = !isWhole;
    let came = await pass();
    // One changed while its first pages were read went to the top, past the page it was on.
    if (isFirst && typeof came === "number" && came > 1) came = await pass();
    return typeof came === "number"
      ? { kind: "read", value: [...known.values()].map(({ row }) => row) }
      : came;
  };
}
