/**
 * "Add many at once": a file's items to catalogue-quotes-service as drafts (D-221), where another
 * device finds them and publishing is the service's. Nothing here lists anything. The same file is
 * the same list: it is started under a digest of what is sent, and each call's rows have a key made
 * from the list and their place, so a retry, a reload, a second tab or another person's device puts
 * each row there once. Pure but for the door it is given (test/import-send.test.ts).
 */
import { type Came, type Door, ask } from "./import-door";
import { type FileItem, group, nameKey } from "./import-items";
import { MAX_ITEMS, MAX_ROWS, MAX_ROWS_BYTES } from "./import-limits";

/** A list thrown away while it was sent is started again this often. */
const RESTARTS = 2;

/** A row as `addImportRows` takes it: what is empty is left out. */
type Row = Partial<Record<"name" | "sizeLabel" | "brand" | "description" | "printedPrice", string>>;

/**
 * The price goes as the page read it, to the cent: Excel's own number, or cents once the store said
 * they are. One the page could not read goes as the file says it, for the store to see.
 */
function rowOf({ name, size, brand, description, cents, said }: FileItem): Row {
  const row = { name, sizeLabel: size, brand, description };
  const printedPrice = cents === undefined ? said : (cents / 100).toFixed(2);
  return Object.fromEntries(
    Object.entries({ ...row, printedPrice }).filter(([, text]) => text !== ""),
  );
}

/**
 * A long file as lists the service takes. The items of one name stay together: the service holds an
 * item against the others of its own list.
 */
export function partsOf(items: readonly FileItem[]): FileItem[][] {
  const parts: FileItem[][] = [];
  for (const same of group(items, ({ name }) => nameKey(name)).values())
    for (let at = 0; at < same.length; at += MAX_ITEMS) {
      const some = same.slice(at, at + MAX_ITEMS);
      const roomy = parts.find((part) => part.length + some.length <= MAX_ITEMS);
      if (roomy === undefined) parts.push(some);
      else roomy.push(...some);
    }
  return parts.map((part) => part.sort((a, b) => a.row - b.row));
}

interface Call {
  importId: string;
  rows: Row[];
  idempotencyKey: string;
}
const bytesOf = (value: unknown): number => new TextEncoder().encode(JSON.stringify(value)).length;

/** A list's rows in calls, by number and by size, each under the key it always has. */
export function callsOf(importId: string, items: readonly FileItem[]): Call[] {
  const calls: Call[] = [];
  let bytes = 0;
  for (const item of items) {
    const row = rowOf(item);
    // With the comma before it.
    const more = bytesOf(row) + 1;
    const last = calls.at(-1);
    if (last === undefined || last.rows.length === MAX_ROWS || bytes + more > MAX_ROWS_BYTES) {
      const call = {
        ...{ importId, rows: [] },
        idempotencyKey: `rows:${importId}:${String(calls.length)}`,
      };
      bytes = bytesOf(call) + more;
      calls.push({ ...call, rows: [row] });
    } else {
      last.rows.push(row);
      bytes += more;
    }
  }
  return calls;
}

/** What a list is known by: every word of it, how it is filed and where. `1` is this way of cutting. */
async function hashOf(...what: unknown[]): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify([1, ...what]));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export interface SentList {
  locationId: string;
  source: "csv" | "xlsx";
  /** What new items are filed and taxed as. */
  category: string;
  tax: string;
  items: readonly FileItem[];
}

/** Sends a checked file; answers the lists it became. */
export async function sendList(
  door: Door,
  { locationId, source, category, tax, items }: SentList,
  /** Called with how many items are there. */
  onSent: (n: number) => void = () => undefined,
): Promise<Came<string[]>> {
  const defaults = { kind: "product", category, taxCategory: tax };
  const ids: string[] = [];
  let sent = 0;
  for (const part of partsOf(items)) {
    const came = await sendPart(
      door,
      {
        ...{ locationId, source, defaults },
        fileHash: await hashOf(locationId, defaults, part.map(rowOf)),
      },
      part,
      (n) => {
        onSent(sent + n);
      },
    );
    if (came.kind !== "read") return came;
    ids.push(came.value);
    sent += part.length;
  }
  return { kind: "read", value: ids };
}

async function sendPart(
  door: Door,
  start: object,
  part: readonly FileItem[],
  onSent: (n: number) => void,
): Promise<Came<string>> {
  for (let restarts = 0; ; restarts += 1) {
    const started = await ask(
      door,
      "startImport",
      { ...start, idempotencyKey: door.newKey() },
      (answer) => textIn(answer, "importId"),
    );
    // CONFLICT is this only here: from the rows it is a list that takes no more of them.
    if (started.kind === "stopped" && started.code === "CONFLICT")
      return { ...started, code: "TOO_MANY_OPEN" };
    if (started.kind !== "read") return started;
    const came = await sendRows(door, callsOf(started.value, part), onSent);
    if (came === undefined) return started;
    // Published or thrown away since it was started: the next start makes a new one.
    const isOver = came.kind === "stopped" && came.code === "INVALID_TRANSITION";
    if (!isOver || restarts === RESTARTS) return came;
  }
}

async function sendRows(door: Door, calls: readonly Call[], onSent: (n: number) => void) {
  let sent = 0;
  for (const call of calls) {
    const came = await ask(door, "addImportRows", call, (answer) => textIn(answer, "status"));
    // The key is taken: somebody else of the store sent these very rows. Only rows that landed
    // leave their key behind.
    const isThere = came.kind === "stopped" && came.code === "IDEMPOTENCY_KEY_REUSED";
    if (came.kind !== "read" && !isThere) return came;
    sent += call.rows.length;
    onSent(sent);
  }
  return undefined;
}

function textIn(answer: unknown, key: string): string | undefined {
  const value =
    typeof answer === "object" && answer !== null
      ? (answer as Record<string, unknown>)[key]
      : undefined;
  return typeof value === "string" ? value : undefined;
}
