import { describe, expect, it } from "vitest";

import {
  type Draft,
  approve,
  dropImport,
  edit,
  finish,
  isUnderWay,
  keepImport,
  newDraft,
  outcomeOf,
  readImport,
} from "../src/lib/import-draft";
import { type Item, sortItems } from "../src/lib/import-items";
import { type Cut, cutBatches } from "../src/lib/import-publish";
import { itemWith } from "./fake-catalogue";

/** What the page keeps between the check and the last batch, so a reload loses nothing. */
const AT = "0190c5a0-0000-7000-8000-0000000000a1";
const KEY = "0190c5a0-0000-7000-8000-0000000000b1";

const item = (id: number, change: Partial<Item> = {}): Item =>
  itemWith({ id, name: `Item ${String(id)}`, price: "5.00", ...change });
const held = (name: string, priceCents: number) => ({
  ...{ id: `p-${name}`, locationId: AT, name, sizeLabel: undefined, priceCents },
  ...{ salePriceCents: undefined, inStock: true, imageKey: undefined, active: true },
});
const shelf = (start: Record<string, string> = {}) => {
  const kept = new Map(Object.entries(start));
  return {
    kept,
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => void kept.set(key, value),
    removeItem: (key: string) => void kept.delete(key),
  };
};

/** One of each: new, a new price, on the list already, unreadable price, left out. */
const ITEMS = [item(2), item(3), item(4), item(5, { price: "" }), item(6, { isOut: true })];
const LIST = [held("Item 3", 400), held("Item 4", 500)];
const cut = (items: Item[], category: string): Cut[] => cutBatches(items, category, () => KEY);
const fresh = (): Draft => newDraft(AT, "groceries", ITEMS);
const pressed = (): Draft => approve(fresh(), sortItems(ITEMS, LIST), cut);

describe("the kept list", () => {
  it("comes back as it was, for a store with that location", () => {
    const storage = shelf();
    const draft: Draft = {
      ...pressed(),
      progress: {
        ...{ saved: { 2: "added" }, refused: [], brands: { "p-Item 3": "House" } },
        sent: { kind: "price", key: KEY, ids: [3] },
      },
    };
    expect(keepImport(storage, draft)).toBe(true);
    expect(readImport(storage, [AT])).toEqual(draft);
    dropImport(storage);
    expect(readImport(storage, [AT])).toBeUndefined();
  });

  it("is dropped when another store has signed in on this tab", () => {
    const storage = shelf();
    keepImport(storage, pressed());
    expect(readImport(storage, ["0190c5a0-0000-7000-8000-0000000000ff"])).toBeUndefined();
    expect(storage.kept.size).toBe(0);
  });

  it("is dropped when it is not one this page could have written, and never a crash", () => {
    const good = JSON.parse(JSON.stringify(pressed())) as Record<string, unknown>;
    const items = good["items"] as Record<string, unknown>[];
    const progress = good["progress"] as Record<string, unknown>;
    const texts = [
      ...["{", "null", "[]", "7", '{"locationId":"x"}', `{"locationId":"${AT}","items":[1]}`],
      ...[
        { version: 0 },
        { version: undefined },
        { category: 5 },
        { items: { length: 1 } },
        { items: [{ ...items[0], isNot: undefined }] },
        { items: [{ ...items[0], brand: undefined }] },
        { items: [{ ...items[0], isOut: "no" }] },
        { items: [{ ...items[0], id: "2" }] },
        { approved: [] },
        { approved: { changes: [{ id: 2, change: { kind: "move" } }], batches: [] } },
        { approved: { changes: [], batches: [{ key: KEY }] } },
        { left: ["2"] },
        { same: "1" },
        { progress: { ...progress, saved: null } },
        { progress: { ...progress, brands: { a: 1 } } },
        { progress: { ...progress, sent: { kind: "add", ids: [2] } } },
      ].map((change) => JSON.stringify({ ...good, ...change })),
    ];
    for (const text of texts) {
      const storage = shelf({ "vp-import": text });
      expect(readImport(storage, [AT]), text.slice(0, 80)).toBeUndefined();
      expect(storage.kept.size, text.slice(0, 80)).toBe(0);
    }
    expect(readImport(shelf({ "vp-import": JSON.stringify(good) }), [AT])).toEqual(good);
  });

  it("says when it cannot be kept, and leaves no older copy to carry on from", () => {
    const storage = shelf({ "vp-import": "old" });
    const full = {
      ...storage,
      setItem: () => {
        throw new Error("quota");
      },
    };
    expect(keepImport(full, pressed())).toBe(false);
    expect(storage.kept.size).toBe(0);
    const refused = {
      ...full,
      getItem: () => {
        throw new Error("denied");
      },
      removeItem: () => {
        throw new Error("denied");
      },
    };
    expect(keepImport(refused, pressed())).toBe(false);
    expect(readImport(refused, [AT])).toBeUndefined();
    dropImport(refused);
  });
});

describe("pressing Publish", () => {
  it("takes what is ready as the store sees it, and notes the rest", () => {
    const draft = pressed();
    expect(draft.approved).toEqual({
      changes: [
        { id: 2, change: { kind: "add" } },
        { id: 3, change: { kind: "price", productId: "p-Item 3", was: 400, cents: 500 } },
      ],
      // Cut and keyed here, so that a copy of the tab sends the same.
      batches: [{ key: KEY, ids: [2] }],
    });
    expect(draft).toMatchObject({ left: [5], same: 1 });
    expect(isUnderWay(fresh())).toBe(false);
    expect(isUnderWay(draft)).toBe(true);
  });

  it("is over once each one is saved or refused, and not while one is on its way", () => {
    const draft = pressed();
    const sent = { kind: "add" as const, key: KEY, ids: [2] };
    const saved = { 2: "added" as const, 3: "updated" as const };
    const at = (progress: Partial<Draft["progress"]>): boolean =>
      isUnderWay({ ...draft, progress: { ...draft.progress, ...progress } });
    expect(at({ saved })).toBe(false);
    expect(at({ saved: { 3: "updated" }, refused: [2] })).toBe(false);
    expect(at({ saved: { 3: "updated" }, sent })).toBe(true);
  });

  it("does not count as already there what the first round saved", () => {
    const first = pressed();
    const progress = { ...first.progress, saved: { 2: "added" as const } };
    const list = [...LIST, held("Item 2", 500)];
    const again = approve({ ...first, progress }, sortItems(ITEMS, list, progress), cut);
    expect(again.same).toBe(1);
    expect(again.progress.saved).toEqual({ 2: "added" });
  });
});

describe("what it came to", () => {
  it("names what is saved, what is not, and what is not known yet", () => {
    const draft: Draft = {
      ...pressed(),
      progress: {
        saved: { 2: "added" },
        refused: [],
        brands: {},
        sent: { kind: "price", key: KEY, ids: [3] },
      },
    };
    const out = outcomeOf(draft);
    expect(out).toMatchObject({ added: 1, updated: 0, same: 1, out: 1 });
    expect(out.saved.map(({ id }) => id)).toEqual([2]);
    expect(out.unsure.map(({ id }) => id)).toEqual([3]);
    expect(out.unsaved).toEqual([]);
    expect(outcomeOf(pressed()).unsaved.map(({ id }) => id)).toEqual([2, 3]);
    const shown = { ...pressed().progress, saved: { 3: "shown" as const } };
    expect(outcomeOf({ ...pressed(), progress: shown })).toMatchObject({ updated: 0, shown: 1 });
  });

  it("leaves to the store what was refused, or had changed by the time it was saved", () => {
    const draft = finish({ ...pressed(), progress: { saved: {}, refused: [2], brands: {} } });
    // With the price that could not be read.
    expect(draft.left).toEqual([5, 2, 3]);
    expect(isUnderWay(draft)).toBe(false);
    expect(outcomeOf(draft)).toMatchObject({ unsaved: [], unsure: [] });
  });
});

describe("typing in an item", () => {
  it("changes that one, and asks the service about a refused one again", () => {
    const start: Draft = { ...pressed(), progress: { saved: {}, refused: [2, 3], brands: {} } };
    const draft = edit(start, [2], { name: "Rice" });
    expect(draft.items.map(({ name }) => name)).toEqual([
      ...["Rice", "Item 3", "Item 4", "Item 5", "Item 6"],
    ]);
    expect(draft.progress.refused).toEqual([3]);
    expect(start.items[0]?.name).toBe("Item 2");
  });

  it("leaves out several at once", () => {
    const draft = edit(fresh(), [2, 5], { isOut: true });
    expect(draft.items.filter(({ isOut }) => isOut).map(({ id }) => id)).toEqual([2, 5, 6]);
  });
});
