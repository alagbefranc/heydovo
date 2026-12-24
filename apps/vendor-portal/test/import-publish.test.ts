import { describe, expect, it } from "vitest";

import { type Item, sortItems } from "../src/lib/import-items";
import {
  ADD_ROWS,
  type Approved,
  type Door,
  MAX_CSV_BYTES,
  PRICE_ROWS,
  type Progress,
  cutBatches,
  listOf,
  publish,
  saveAlone,
} from "../src/lib/import-publish";
import { AT, LOST, type Service, idOf, itemWith, no, service } from "./fake-catalogue";

/**
 * Saving a checked list: batches that land whole or not at all, each under its own key, against a
 * stand-in for the service that keeps its rules (fake-catalogue.ts).
 */

const item = (id: number, change: Partial<Item> = {}): Item =>
  itemWith({ id, name: `Item ${String(id)}`, price: "5.00", ...change });
const items = (n: number): Item[] => Array.from({ length: n }, (_, i) => item(i + 2));
const START: Progress = { saved: {}, refused: [], brands: {} };

/** What the store saw as ready when it pressed Publish, with the keys it goes under. */
const approve = (s: Service, all: Item[], found = START): Approved => {
  const ready = sortItems(all, s.rows, found).flatMap(({ item: one, change }) =>
    change === undefined ? [] : [{ one, change }],
  );
  const adds = ready.flatMap(({ one, change }) => (change.kind === "add" ? [one] : []));
  return {
    changes: ready.map(({ one, change }) => ({ id: one.id, change })),
    batches: cutBatches(adds, "groceries", s.door.newKey),
  };
};

const run = (
  s: Service,
  all: Item[],
  approved = approve(s, all),
  progress = START,
  door: Door = s.door,
) =>
  publish(door, {
    ...{ locationId: AT, category: "groceries", items: all, approved, progress },
    keep: (now) => {
      // As the page keeps it: only what can be written down.
      s.kept = JSON.parse(JSON.stringify(now)) as Progress;
      return true;
    },
  });
/** Press "Carry on", after a reload: only what was kept is known. */
const carryOn = (s: Service, all: Item[], approved: Approved) => run(s, all, approved, s.kept);
const names = (s: Service): string[] => s.rows.map(({ name }) => name);

describe("adding", () => {
  it("sends every item once, in batches, each under its own key", async () => {
    const s = service();
    const all = items(ADD_ROWS * 2 + 1);
    expect(await run(s, all)).toEqual({ kind: "done" });
    expect(s.rows.map(({ name }) => name)).toEqual(all.map(({ name }) => name));
    expect(s.writes().map(({ csv }) => (csv?.length ?? 0) - 1)).toEqual([ADD_ROWS, ADD_ROWS, 1]);
    expect(new Set(s.writes().map(({ body }) => body["idempotencyKey"])).size).toBe(3);
    expect(Object.values(s.kept?.saved ?? {})).toEqual(all.map(() => "added"));
    expect(s.kept?.sent).toBeUndefined();
  });

  it("writes text as text, whatever is in it, and the store's own tax for each", async () => {
    const s = service();
    const name = '=Rice, "aged"';
    await run(s, [item(2, { name, size: "10 lb", description: "a\nb", tax: "general" }), item(3)]);
    expect(s.writes()[0]?.csv).toEqual([
      [
        ...["name", "description", "brand", "sizeLabel"],
        ...["category", "priceCents", "taxCategory", "inStock"],
      ],
      ['Rice, "aged"', "a b", "", "10 lb", "groceries", "500", "general", "true"],
      ["Item 3", "", "", "", "groceries", "500", "grocery", "true"],
    ]);
  });

  it("keeps a batch of long texts under the size the portal takes", async () => {
    const s = service();
    // Three bytes a letter, as many alphabets need.
    const all = items(ADD_ROWS).map((one) => ({ ...one, description: "ਪ".repeat(1000) }));
    expect((await run(s, all)).kind).toBe("done");
    expect(s.rows).toHaveLength(ADD_ROWS);
    for (const { body } of s.writes())
      expect((body["contentBase64"] as string).length).toBeLessThanOrEqual(
        Math.ceil(MAX_CSV_BYTES / 3) * 4,
      );
  });

  it("knows a batch landed though its answer was lost: the same request, one of each item", async () => {
    const s = service();
    s.odd = (method, n) => (method === "bulkUpload" && n === 1 ? "lost" : undefined);
    const all = items(3);
    expect(await run(s, all)).toEqual({ kind: "done" });
    expect(s.rows).toHaveLength(3);
    const [first, second] = s.writes();
    expect(second?.body).toEqual(first?.body);
  });

  it("stops when it cannot be sure, says what is saved, and carries on without doubles", async () => {
    const s = service();
    const all = items(ADD_ROWS * 3);
    const approved = approve(s, all);
    // The second batch lands, and nothing is heard from then on.
    s.odd = (method, n) =>
      method === "bulkUpload" && n >= 2 ? (n === 2 ? "lost" : LOST) : undefined;
    expect(await run(s, all, approved)).toEqual({
      kind: "stopped",
      code: "UNAVAILABLE",
      isUnsure: true,
    });
    expect(Object.keys(s.kept?.saved ?? {})).toHaveLength(ADD_ROWS);
    expect(s.kept?.sent?.ids).toHaveLength(ADD_ROWS);
    expect(s.rows).toHaveLength(ADD_ROWS * 2);

    s.odd = () => undefined;
    expect(await carryOn(s, all, approved)).toEqual({ kind: "done" });
    expect(s.rows.map(({ name }) => name)).toEqual(all.map(({ name }) => name));
  });

  it("keeps the batch's key before it leaves, so a page closed meanwhile still knows it", async () => {
    const s = service();
    const all = items(2);
    const approved = approve(s, all);
    let before: Progress | undefined;
    s.odd = (method) => {
      if (method === "bulkUpload") before = structuredClone(s.kept);
      return undefined;
    };
    await run(s, all, approved);
    const [write] = s.writes();
    expect(before?.sent).toMatchObject({ key: write?.body["idempotencyKey"], ids: [2, 3] });

    // Closed right there: the batch had landed, and it is still one of each.
    s.odd = () => undefined;
    expect(await run(s, all, approved, before)).toEqual({ kind: "done" });
    expect(s.rows).toHaveLength(2);
  });

  it("takes a key the service has under other words as landed", async () => {
    const s = service();
    const all = items(1);
    s.odd = (method) => (method === "bulkUpload" ? no(409, "IDEMPOTENCY_KEY_REUSED") : undefined);
    expect(await run(s, all)).toEqual({ kind: "done" });
    expect(s.kept?.saved).toEqual({ 2: "added" });
  });

  it("saves the others when the service refuses one, and names it", async () => {
    const s = service();
    const all = [item(2), item(3, { name: "refused" }), item(4)];
    expect(await run(s, all)).toEqual({ kind: "done" });
    expect(s.rows.map(({ name }) => name)).toEqual(["Item 2", "Item 4"]);
    expect(s.kept?.refused).toEqual([3]);
    const [first, second] = s.writes();
    expect(second?.body["idempotencyKey"]).not.toBe(first?.body["idempotencyKey"]);
  });

  it("stops on a refusal of the whole batch, which saved nothing", async () => {
    const s = service();
    s.odd = (method) => (method === "bulkUpload" ? no(404, "NOT_FOUND") : undefined);
    expect(await run(s, items(2))).toEqual({ kind: "stopped", code: "NOT_FOUND", isUnsure: false });
    expect(s.kept).toEqual(START);
  });

  it("waits its turn when the service says it is too much at once", async () => {
    const s = service();
    s.odd = (method, n) =>
      method === "bulkUpload" && n <= 2 ? no(429, "RATE_LIMITED") : undefined;
    expect(await run(s, items(2))).toEqual({ kind: "done" });
    expect(s.rows).toHaveLength(2);
    expect(s.waits.length).toBe(2);
  });

  it("still tries again after a wait, and is still unsure when the last word is a refusal", async () => {
    const s = service();
    s.odd = (method, n) => {
      if (method !== "bulkUpload") return undefined;
      return n <= 3 ? no(429, "RATE_LIMITED") : n === 4 ? "lost" : undefined;
    };
    expect(await run(s, items(2))).toEqual({ kind: "done" });
    expect(s.rows).toHaveLength(2);

    const other = service();
    other.odd = (method, n) =>
      method === "bulkUpload" ? (n === 1 ? "lost" : no(403, "FORBIDDEN")) : undefined;
    expect(await run(other, items(2))).toEqual({
      kind: "stopped",
      code: "FORBIDDEN",
      isUnsure: true,
    });
    expect(other.kept?.sent?.ids).toEqual([2, 3]);
  });

  it("goes to the sign-in when the session is over", async () => {
    const s = service();
    s.odd = (method) => (method === "bulkUpload" ? no(401, "UNAUTHENTICATED") : undefined);
    expect(await run(s, items(2))).toEqual({ kind: "ended" });
  });

  it("does not add what somebody added meanwhile", async () => {
    const s = service();
    const all = items(3);
    const approved = approve(s, all);
    s.add({ name: "Item 3", priceCents: 500 });
    expect(await run(s, all, approved)).toEqual({ kind: "done" });
    expect(s.rows.map(({ name }) => name).sort()).toEqual(["Item 2", "Item 3", "Item 4"]);
    expect(s.kept?.saved[3]).toBe("same");
  });

  it("leaves to the store what is no longer as it saw it", async () => {
    const s = service();
    const all = items(2);
    const approved = approve(s, all);
    s.add({ name: "Item 3", priceCents: 900 });
    expect(await run(s, all, approved)).toEqual({ kind: "done" });
    expect(s.kept?.saved).toEqual({ 2: "added" });
    expect(s.rows.find(({ name }) => name === "Item 3")?.priceCents).toBe(900);
  });
});

describe("one list saved from two places", () => {
  /** B saves the whole list while A is at its first batch. */
  const meanwhile = (s: Service, other: () => Promise<unknown>): Door => {
    let isDone = false;
    return {
      ...s.door,
      post: async (path, body) => {
        const answer = await s.door.post(path, body);
        if (path.endsWith("bulkUpload") && !isDone) {
          isDone = true;
          await other();
        }
        return answer;
      },
    };
  };

  it("lands once when a tab was copied, for both send the same batches under the same keys", async () => {
    const s = service();
    // Several batches each, and no more: the whole list is looked through before every one of them.
    const all = items(ADD_ROWS * 5);
    const approved = approve(s, all);
    expect(approved.batches).toHaveLength(5);
    await Promise.all([run(s, all, approved), run(s, all, structuredClone(approved))]);
    expect(names(s)).toHaveLength(all.length);
    expect(new Set(names(s)).size).toBe(all.length);
  });

  it("agrees on the key of what is left of a batch, too", async () => {
    const s = service();
    const all = [item(2), item(3, { name: "refused" }), ...items(20).slice(2)];
    const approved = approve(s, all);
    await Promise.all([run(s, all, approved), run(s, all, structuredClone(approved))]);
    expect(names(s)).toHaveLength(19);
    const keys = s.writes().map(({ body }) => body["idempotencyKey"]);
    // The whole batch, and it without the refused one: each the same from both.
    expect(new Set(keys).size).toBe(2);
  });

  it("reads the list again before each batch, so what another device landed is matched", async () => {
    const s = service();
    const all = items(ADD_ROWS * 3);
    const [a, b] = [approve(s, all), approve(s, all)];
    expect(a.batches[0]?.key).not.toBe(b.batches[0]?.key);
    const door = meanwhile(s, () => run(s, all, b));
    expect(await run(s, all, a, START, door)).toEqual({ kind: "done" });
    expect(names(s).sort()).toEqual(all.map(({ name }) => name).sort());
    expect(Object.values(s.kept?.saved ?? {}).filter((as) => as === "same")).toHaveLength(
      ADD_ROWS * 2,
    );
  });

  it("sends the rest of a batch when only some of it was landed elsewhere", async () => {
    const s = service();
    const all = items(4);
    const approved = approve(s, all);
    s.add({ name: "Item 3", priceCents: 500 });
    await run(s, all, approved);
    expect(names(s).sort()).toEqual(["Item 2", "Item 3", "Item 4", "Item 5"]);
    // Other rows, so another key: under the first one the service would refuse them.
    expect(s.writes()[0]?.body["idempotencyKey"]).not.toBe(approved.batches[0]?.key);
  });

  it("asks the list little: the pages that are new, not all of them each time", async () => {
    const s = service(Array.from({ length: 400 }, (_, i) => ({ name: `Old ${String(i)}` })));
    await run(s, items(ADD_ROWS * 4));
    const reads = s.calls.filter(({ method }) => method === "listVendorProducts").length;
    // Eight pages and a look back at the first; then what the batch before landed, and one more.
    expect(reads).toBeLessThanOrEqual(9 + 4 * 2);
  });
});

describe("one tab at a time", () => {
  /** The browser's locks, as the tabs of one store share them. */
  const locks = () => {
    const taken = new Set<string>();
    return {
      taken,
      request: async (name: string, options: LockOptions, use: LockGrantedCallback<unknown>) => {
        expect(options).toEqual({ ifAvailable: true });
        if (taken.has(name)) return use(null);
        taken.add(name);
        try {
          return await use({ name, mode: "exclusive" });
        } finally {
          taken.delete(name);
        }
      },
    } as unknown as Pick<LockManager, "request"> & { taken: Set<string> };
  };

  it("saves for a location, and the other one is told to wait", async () => {
    const shared = locks();
    let finish: (value?: unknown) => void = () => undefined;
    const first = saveAlone(shared, AT, () => new Promise((resolve) => (finish = resolve)));
    let isRun = false;
    const second = () =>
      saveAlone(shared, AT, () => {
        isRun = true;
        return Promise.resolve("saved");
      });
    expect(await second()).toBe("busy");
    expect(isRun).toBe(false);
    // Another location's list is nobody's to wait for.
    expect(await saveAlone(shared, idOf(9), () => Promise.resolve("saved"))).toBe("saved");
    finish();
    await first;
    expect(await second()).toBe("saved");
    expect(shared.taken.size).toBe(0);
  });

  it("goes on in a browser without locks: the keys and the list hold there too", async () => {
    expect(await saveAlone(undefined, AT, () => Promise.resolve("saved"))).toBe("saved");
  });
});

describe("a list the page cannot keep", () => {
  it("is not sent: without its key kept, a batch could be added twice", async () => {
    const s = service();
    const all = items(3);
    const came = await publish(s.door, {
      ...{ locationId: AT, category: "groceries", items: all, approved: approve(s, all) },
      progress: START,
      keep: () => false,
    });
    expect(came).toEqual({ kind: "stopped", code: "NOT_KEPT", isUnsure: false });
    expect(s.writes()).toHaveLength(0);
  });

  it("stops before the next batch when there is no room left half-way", async () => {
    const s = service();
    const all = items(ADD_ROWS + 1);
    const came = await publish(s.door, {
      ...{ locationId: AT, category: "groceries", items: all, approved: approve(s, all) },
      progress: START,
      keep: ({ saved }) => Object.keys(saved).length === 0,
    });
    expect(came).toMatchObject({ code: "NOT_KEPT", isUnsure: false });
    expect(s.rows).toHaveLength(ADD_ROWS);
  });
});

describe("changing prices", () => {
  const list = (n: number) =>
    service(
      Array.from({ length: n }, (_, i) => ({
        name: `Item ${String(i + 2)}`,
        priceCents: 400,
        sizeLabel: undefined,
        description: "Kept",
        taxCategory: "general",
        category: "household",
        inStock: i % 2 === 0,
      })),
    );

  it("changes the price and sends the rest back as the store has it now", async () => {
    const s = list(3);
    const before = structuredClone(s.rows);
    expect(await run(s, items(3))).toEqual({ kind: "done" });
    const at = { updatedAt: expect.any(String) as string };
    expect(s.rows).toEqual(before.map((row) => ({ ...row, priceCents: 500, ...at })));
    // Only what every row must have: an empty cell of any other column would clear it.
    expect(s.writes()[0]?.csv?.[0]).toEqual([
      ...["productId", "name", "category", "priceCents", "taxCategory", "inStock"],
    ]);
    expect(Object.values(s.kept?.saved ?? {})).toEqual(["updated", "updated", "updated"]);
  });

  it("goes a few at a time, after the new ones", async () => {
    const s = list(PRICE_ROWS + 1);
    const all = [...items(PRICE_ROWS + 1), item(500)];
    expect(await run(s, all)).toEqual({ kind: "done" });
    expect(s.writes().map(({ csv }) => (csv?.length ?? 0) - 1)).toEqual([1, PRICE_ROWS, 1]);
  });

  it("reads the stock again when it had to wait, so a sold-out item stays sold out", async () => {
    const s = list(2);
    const [first] = s.rows;
    s.odd = (method, n) => {
      if (method !== "getVendorProduct" || n !== 2) return undefined;
      // Sold out at the counter while the page waits.
      if (first !== undefined) first.inStock = false;
      return no(429, "RATE_LIMITED");
    };
    expect(await run(s, items(2))).toEqual({ kind: "done" });
    expect(s.rows[0]).toMatchObject({ priceCents: 500, inStock: false });
  });

  it("does not write over a price somebody changed meanwhile", async () => {
    const s = list(2);
    const all = items(2);
    const approved = approve(s, all);
    s.odd = (method, n) => {
      if (method === "getVendorProduct" && n === 1)
        Object.assign(s.rows[0] ?? {}, { priceCents: 450 });
      return undefined;
    };
    expect(await run(s, all, approved)).toEqual({ kind: "done" });
    expect(s.rows.map(({ priceCents }) => priceCents)).toEqual([450, 500]);
    expect(s.kept?.saved).toEqual({ 3: "updated" });
  });

  it("carries on after a lost answer without sending an old stock back", async () => {
    const s = list(2);
    const all = items(2);
    const approved = approve(s, all);
    s.odd = (method, n) => (method === "bulkUpload" ? (n === 1 ? "lost" : LOST) : undefined);
    // It landed; the page looks again and sees the new prices.
    expect(await run(s, all, approved)).toEqual({ kind: "done" });
    expect(s.writes()).toHaveLength(1);
    expect(s.kept?.saved).toEqual({ 2: "updated", 3: "updated" });
  });

  it("does not put one brand's price on another: it asks", async () => {
    const s = list(3);
    s.touch(s.rows[0], { brand: "Tilda" });
    s.touch(s.rows[1], { brand: "Zebra" });
    const all = [item(2, { brand: "Zebra" }), item(3, { brand: "ZEBRA" }), item(4)];
    expect(await run(s, all)).toEqual({ kind: "done" });
    expect(s.rows.map(({ priceCents }) => priceCents)).toEqual([400, 500, 500]);
    expect(s.kept?.saved).toEqual({ 3: "updated", 4: "updated" });
    expect(s.kept?.brands).toEqual({ [idOf(1)]: "Tilda" });
    expect(sortItems(all, s.rows, s.kept)[0]?.problems).toMatchObject([
      { kind: "which", brand: "Tilda" },
    ]);

    // The store says it is the same one all the same.
    const said = [item(2, { brand: "Zebra", is: idOf(1) })];
    expect(await run(s, said, approve(s, said, s.kept), s.kept)).toEqual({ kind: "done" });
    expect(s.rows[0]).toMatchObject({ priceCents: 500, brand: "Tilda" });
  });

  it("leaves a hidden one hidden, and shows it again only on the store's word", async () => {
    const s = list(3);
    for (const row of s.rows) s.touch(row, { active: false });
    const all = [item(2), item(3, { isShown: true }), item(4, { price: "4.00", isShown: true })];
    expect(await run(s, all)).toEqual({ kind: "done" });
    expect(s.rows.map(({ priceCents, active }) => [priceCents, active])).toEqual([
      [500, false],
      [500, true],
      [400, true],
    ]);
    expect(s.kept?.saved).toEqual({ 2: "updated", 3: "shown", 4: "shown" });
    // Only where it is to change: a store that hides one meanwhile keeps it hidden.
    expect(s.writes().map(({ csv }) => csv?.[0]?.includes("active"))).toEqual([false, true]);
  });

  it("leaves out one that is gone", async () => {
    const s = list(2);
    const all = items(2);
    const approved = approve(s, all);
    s.odd = (method, n) =>
      method === "getVendorProduct" && n === 1 ? no(404, "NOT_FOUND") : undefined;
    expect(await run(s, all, approved)).toEqual({ kind: "done" });
    expect(s.kept?.saved).toEqual({ 3: "updated" });
  });

  it("stops when the store's own values cannot be read, and sends nothing", async () => {
    const s = list(1);
    s.odd = (method) => (method === "getVendorProduct" ? LOST : undefined);
    expect(await run(s, items(1))).toEqual({
      kind: "stopped",
      code: "UNAVAILABLE",
      isUnsure: false,
    });
    expect(s.writes()).toHaveLength(0);
  });
});

describe("the store's list", () => {
  const many = (n: number): { name: string }[] =>
    Array.from({ length: n }, (_, i) => ({ name: `Item ${String(i)}` }));
  const read = async (list: ReturnType<typeof listOf>): Promise<string[]> => {
    const came = await list();
    return came.kind === "read" ? came.rows.map(({ name }) => name) : [];
  };

  it("is read whole, for the one location", async () => {
    const s = service([...many(120), { name: "Elsewhere", locationId: idOf(999) }]);
    expect(await read(listOf(s.door, AT))).toHaveLength(120);
  });

  it("does not miss one that moved to the top while it was being read", async () => {
    const s = service(many(120));
    s.odd = (method, n) => {
      if (method === "listVendorProducts" && n === 2) s.touch(s.rows[5]);
      return undefined;
    };
    expect(new Set(await read(listOf(s.door, AT))).size).toBe(120);
  });

  it("knows on asking again what is new and what changed, wherever it stands", async () => {
    const s = service(many(200));
    const list = listOf(s.door, AT);
    await read(list);
    // More new ones than a page holds, under one that only changed.
    for (let i = 0; i < 70; i += 1) s.add({ name: `New ${String(i)}` });
    s.touch(s.rows[3], { name: "Changed" });
    const now = await read(list);
    expect(now).toHaveLength(270);
    expect(now).toContain("Changed");
    expect(now).not.toContain("Item 3");
    const calls = s.calls.length;
    await read(list);
    expect(s.calls.length - calls).toBe(1);
  });

  it("waits when it is too much at once, and tries again when it is not reached", async () => {
    const s = service([{}]);
    s.odd = (_, n) => (n === 1 ? no(429, "RATE_LIMITED") : n === 2 ? LOST : undefined);
    expect((await listOf(s.door, AT)()).kind).toBe("read");
    s.odd = () => LOST;
    expect(await listOf(s.door, AT)()).toEqual({
      ...{ kind: "stopped", code: "UNAVAILABLE", isUnsure: false },
    });
    s.odd = () => no(401, "UNAUTHENTICATED");
    expect(await listOf(s.door, AT)()).toEqual({ kind: "ended" });
  });
});
