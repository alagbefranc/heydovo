import { IMPORT_MAX_ITEMS, IMPORT_MAX_OPEN, IMPORT_MAX_ROWS } from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import type { FileItem } from "../src/lib/import-items";
import { MAX_ITEMS, MAX_OPEN, MAX_ROWS, MAX_ROWS_BYTES } from "../src/lib/import-limits";
import { callsOf, partsOf, sendList } from "../src/lib/import-send";
import { AT, LOST, type Service, idOf, no, service } from "./fake-catalogue";

/** A file's items on their way to drafts, against the service's own code (fake-catalogue.ts). */

const item = (row: number, change: Partial<FileItem> = {}): FileItem => ({
  ...{ row, name: `Item ${String(row)}`, size: "", brand: "", description: "" },
  ...{ cents: 500, said: "5.00", was: "" },
  ...change,
});
const items = (n: number): FileItem[] => Array.from({ length: n }, (_, i) => item(i + 2));
const send = (s: Service, all: FileItem[], onSent?: (n: number) => void) =>
  sendList(
    s.door,
    { locationId: AT, source: "csv", category: "groceries", tax: "grocery", items: all },
    onSent,
  );
interface Seen {
  counts: Record<string, number>;
  status: string;
  items: { name?: string; priceCents?: number; printedPrice?: string; position: number }[];
}
const draft = async (s: Service, importId: string): Promise<Seen> => {
  const all: Seen["items"] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = (await s.answer("getImport", {
      importId,
      page: { limit: 50, ...(cursor === undefined ? {} : { cursor }) },
    })) as Seen & { nextCursor?: string };
    all.push(...page.items);
    if (page.nextCursor === undefined) return { ...page, items: all };
    cursor = page.nextCursor;
  }
};
const open = async (s: Service): Promise<string[]> =>
  (
    (await s.answer("listImports", { page: { limit: 50 } })) as { items: { importId: string }[] }
  ).items.map(({ importId }) => importId);

describe("cutting a list", () => {
  it("goes by the service's own limits", () => {
    expect([MAX_ITEMS, MAX_ROWS, MAX_OPEN]).toEqual([
      ...[IMPORT_MAX_ITEMS, IMPORT_MAX_ROWS, IMPORT_MAX_OPEN],
    ]);
  });

  it("keeps to what one list of drafts holds, with every item in one of them", () => {
    const parts = partsOf(items(1_201));
    expect(parts.map((part) => part.length)).toEqual([500, 500, 201]);
    expect(parts.flat()).toEqual(items(1_201));
  });

  it("keeps the items of one name together, where they are held against each other", () => {
    const all = [...items(499), item(900, { name: "Rice", size: "1 lb" })];
    const parts = partsOf([...all, item(901, { name: "rice", size: "2 lb" }), item(902)]);
    expect(parts.map((part) => part.map(({ row }) => row).slice(-2))).toEqual([
      [500, 902],
      [900, 901],
    ]);
    // More of one name than a list holds: nothing is left behind.
    const same = items(501).map((one) => ({ ...one, name: "Rice" }));
    expect(partsOf(same).map((part) => part.length)).toEqual([500, 1]);
  });

  it("sends at most 100 rows a call, and never more than the portal takes", () => {
    const small = callsOf(idOf(1), items(250));
    expect(small.map(({ rows }) => rows.length)).toEqual([100, 100, 50]);
    expect(new Set(small.map(({ idempotencyKey }) => idempotencyKey)).size).toBe(3);
    // Letters of three bytes, and signs that take two in JSON.
    const long = items(100).map((one) => ({ ...one, description: '饭"'.repeat(5_000) }));
    const calls = callsOf(idOf(1), long);
    expect(calls.length).toBeGreaterThan(1);
    expect(calls.flatMap(({ rows }) => rows)).toHaveLength(100);
    for (const call of calls)
      expect(new TextEncoder().encode(JSON.stringify(call)).length).toBeLessThanOrEqual(
        MAX_ROWS_BYTES,
      );
  });

  it("cuts one list the same way every time, under the same keys", () => {
    expect(callsOf(idOf(1), items(250))).toEqual(callsOf(idOf(1), items(250)));
    expect(callsOf(idOf(2), items(1))[0]?.idempotencyKey).not.toBe(
      callsOf(idOf(1), items(1))[0]?.idempotencyKey,
    );
  });
});

describe("sending a list", () => {
  it("makes drafts of its rows, in order, and publishes nothing", async () => {
    const s = await service();
    const said: number[] = [];
    const came = await send(s, items(250), (n) => said.push(n));
    expect(said).toEqual([100, 200, 250]);
    expect(came).toMatchObject({ kind: "read" });
    const [id = ""] = came.kind === "read" ? came.value : [];
    const { items: all, counts } = await draft(s, id);
    expect(all.map(({ name }) => name)).toEqual(items(250).map(({ name }) => name));
    expect(counts).toMatchObject({ ready: 250, needsFix: 0 });
    expect(s.rows).toHaveLength(0);
  });

  it("sends a price as the page read it, and as the file says it when it could not", async () => {
    const s = await service();
    const came = await send(s, [
      item(2, { cents: 499, said: "499" }),
      item(3, { cents: 101_250, said: "$1,012.50" }),
      item(4, { cents: 1429, said: "14.289" }),
      item(5, { cents: undefined, said: "market price" }),
      item(6, { cents: undefined, said: "" }),
      item(7, { cents: 1200, said: "12" }),
    ]);
    const [id = ""] = came.kind === "read" ? came.value : [];
    const { items: all } = await draft(s, id);
    expect(all.map(({ priceCents }) => priceCents)).toEqual([
      ...[499, 101_250, 1429, undefined, undefined, 1200],
    ]);
    expect(all[3]?.printedPrice).toBe("market price");
  });

  it("does it once when every answer is lost on its way", async () => {
    const s = await service();
    s.odd = (_, n) => (n % 2 === 1 ? "lost" : undefined);
    const came = await send(s, items(250));
    const ids = await open(s);
    expect(came).toEqual({ kind: "read", value: ids });
    expect((await draft(s, ids[0] ?? "")).items).toHaveLength(250);
  });

  it("carries on where it was cut off when the same file is chosen again", async () => {
    const s = await service();
    s.odd = (method, n) => (method === "addImportRows" && n >= 2 ? LOST : undefined);
    expect(await send(s, items(250))).toMatchObject({ kind: "stopped", isUnsure: true });
    s.odd = () => undefined;
    const came = await send(s, items(250));
    const ids = await open(s);
    expect(came).toEqual({ kind: "read", value: ids });
    expect((await draft(s, ids[0] ?? "")).items).toHaveLength(250);
  });

  it("is one list when two devices, or two people, send it at the same moment", async () => {
    const s = await service();
    const mine = send(s, items(120));
    const twice = await Promise.all([mine, send(s, items(120))]);
    s.actor = s.actorOf({ role: "manager" });
    const theirs = await send(s, items(120));
    const ids = await open(s);
    expect(ids).toHaveLength(1);
    expect([...twice, theirs]).toEqual(Array(3).fill({ kind: "read", value: ids }));
    expect((await draft(s, ids[0] ?? "")).items).toHaveLength(120);
  });

  it("starts again when the list was thrown away while it was being sent", async () => {
    const s = await service();
    s.odd = (method, n) => {
      if (method !== "addImportRows" || n !== 2) return undefined;
      return no(409, "INVALID_TRANSITION");
    };
    const first = s.calls;
    const came = await send(s, items(150));
    expect(came.kind).toBe("read");
    expect(first.filter(({ method }) => method === "startImport")).toHaveLength(2);
    // And does not go on for ever.
    s.odd = (method) => (method === "addImportRows" ? no(409, "INVALID_TRANSITION") : undefined);
    expect(await send(s, items(3))).toMatchObject({ kind: "stopped", code: "INVALID_TRANSITION" });
  });

  it("takes the longest file there is as four lists", async () => {
    const s = await service();
    const came = await send(s, items(2_000));
    expect(came.kind === "read" && came.value).toHaveLength(4);
  });

  it("does not say so of a list that takes no more rows: that is another refusal", async () => {
    const s = await service();
    s.odd = (method) => (method === "addImportRows" ? no(409, "CONFLICT") : undefined);
    expect(await send(s, items(3))).toMatchObject({ kind: "stopped", code: "CONFLICT" });
  });

  it("says when the store has ten lists open already, and adds nothing", async () => {
    const s = await service();
    for (let i = 0; i < MAX_OPEN; i += 1) await send(s, [item(i, { name: `List ${String(i)}` })]);
    expect(await send(s, items(3))).toMatchObject({ kind: "stopped", code: "TOO_MANY_OPEN" });
    expect(await open(s)).toHaveLength(MAX_OPEN);
  });
});
