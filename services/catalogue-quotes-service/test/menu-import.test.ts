import type { catalogueQuotesMethods, VendorActor } from "@heydovo/contracts";
import { catalogueQuotesEvents, IMPORT_DAYS, IMPORT_MAX_OPEN } from "@heydovo/contracts";
import { RPC_FIXTURES } from "@heydovo/contracts/fixtures";
import { describe, expect, it } from "vitest";
import type { z } from "zod";

import { uuidv7 } from "../src/lib/ids";
import type { RestrictedWords } from "../src/restricted-words";
import { DAY, key, listProduct, meta, MINUTE, must, productInput, setup } from "./helpers";
import type { FakeVendor, Setup } from "./helpers";

/**
 * The menu import (D-221): drafts, the check of each item, publishing and clean-up, in memory. That
 * an item is listed once and only once when two calls run at the same moment is proved on Postgres
 * (test/integration/menu-import.test.ts), as are the rows each actor sees (pgTAP 54).
 */

type M = typeof catalogueQuotesMethods;
type Answer<K extends keyof M> = z.output<M[K]["output"]>;
type Actor = z.input<typeof VendorActor>;
type Item = Answer<"getImport">["items"][number];
type Row = Record<string, unknown>;

const DEFAULTS = { category: "groceries", taxCategory: "basic_grocery" };

/** A store with the calls the import page makes, as its owner unless said otherwise. */
function shop(options: { kind?: "product" | "service"; restricted?: RestrictedWords } = {}) {
  const t = setup(options.restricted === undefined ? {} : { restricted: options.restricted });
  const v = t.addVendor({ kind: options.kind ?? "product" });
  const owner = t.actorOf(v);
  const start = async (over: Row = {}, actor: Actor = owner) =>
    (await t.h.startImport(
      {
        ...{ actor, locationId: v.locationId, source: "csv", defaults: DEFAULTS },
        ...{ idempotencyKey: key(), ...over },
      },
      meta(),
    )) as Answer<"startImport">;
  const add = async (importId: string, rows: Row[], over: Row = {}, actor: Actor = owner) =>
    (await t.h.addImportRows(
      { actor, importId, rows, idempotencyKey: key(), ...over },
      meta(),
    )) as Answer<"addImportRows">;
  const get = async (importId: string, over: Row = {}, actor: Actor = owner) =>
    (await t.h.getImport(
      { actor, importId, page: { limit: 50 }, ...over },
      meta(),
    )) as Answer<"getImport">;
  const list = async (over: Row = {}, actor: Actor = owner) =>
    (await t.h.listImports({ actor, ...over }, meta())) as Answer<"listImports">;
  const save = async (importId: string, item: Item, over: Row = {}, actor: Actor = owner) =>
    (await t.h.saveImportItem(
      {
        ...{ actor, importId, itemId: item.itemId, idempotencyKey: key() },
        ...("drop" in over ? over : { fields: fieldsOf(item), ...over }),
      },
      meta(),
    )) as Item;
  const publish = async (importId: string, itemIds: string[], over: Row = {}, actor = owner) =>
    (await t.h.publishImport(
      { actor, importId, itemIds, idempotencyKey: key(), ...over },
      meta(),
    )) as Answer<"publishImport">;
  const discard = async (importId: string, actor: Actor = owner) =>
    (await t.h.discardImport(
      { actor, importId, idempotencyKey: key() },
      meta(),
    )) as Answer<"discardImport">;
  /** An import with these rows, and its items. */
  const drafted = async (rows: Row[], over: Row = {}) => {
    const { importId } = await start(over);
    await add(importId, rows);
    return { importId, items: (await get(importId)).items };
  };
  const products = () => t.memory.state.products;
  return { t, v, owner, start, add, get, list, save, publish, discard, drafted, products };
}

/** The item as the page sends it back: every field it shows. */
function fieldsOf(item: Item): Row {
  const { kind, name, description, category, priceCents, brand, sizeLabel, unit } = item;
  const { taxCategory, inStock, stockQty, pricingType, hourlyRateCents, calloutFeeCents } = item;
  const all = {
    ...{ kind, name, description, category, priceCents, brand, sizeLabel, unit },
    ...{ taxCategory, inStock, stockQty, pricingType, hourlyRateCents, calloutFeeCents },
  };
  return Object.fromEntries(Object.entries(all).filter(([, value]) => value !== undefined));
}

const refused = (code: string) => expect.objectContaining({ code }) as Error;
const HASH = "a".repeat(64);
const manager = (t: Setup, v: FakeVendor, locationIds: string[]) =>
  t.actorOf(v, { role: "manager", locationIds });

describe("startImport", () => {
  it("starts an empty import for 30 days, and the same call again answers the same one", async () => {
    const s = shop();
    const idempotencyKey = key();
    const first = await s.start({ idempotencyKey });
    expect(first.status).toBe("open");
    expect(await s.start({ idempotencyKey })).toEqual(first);
    expect(s.t.memory.state.imports).toHaveLength(1);
    expect(await s.get(first.importId)).toEqual({
      ...{ importId: first.importId, locationId: s.v.locationId, source: "csv", status: "open" },
      counts: { needsFix: 0, ready: 0, published: 0, dropped: 0 },
      createdAt: new Date(s.t.now()).toISOString(),
      expiresAt: new Date(s.t.now() + IMPORT_DAYS * DAY).toISOString(),
      ...{ pages: [], items: [] },
    });
  });

  it("answers the import still open for the same file at the same location, as it was started", async () => {
    const s = shop();
    const first = await s.start({ fileHash: HASH });
    await s.add(first.importId, [{ name: "Garri", printedPrice: "8.99" }]);
    expect(await s.start({ fileHash: HASH, defaults: { category: "drinks" } })).toEqual({
      importId: first.importId,
      status: "ready",
    });
    expect((await s.get(first.importId)).items[0]?.category).toBe("groceries");
  });

  it("starts another for the same file elsewhere, or once the first is over", async () => {
    const s = shop();
    const other = uuidv7();
    s.v.otherLocationIds = [other];
    const first = await s.start({ fileHash: HASH });
    const there = await s.start({ fileHash: HASH, locationId: other });
    expect(there.importId).not.toBe(first.importId);
    await s.discard(first.importId);
    const second = await s.start({ fileHash: HASH });
    expect(second.importId).not.toBe(first.importId);
    s.t.advance(IMPORT_DAYS * DAY);
    const third = await s.start({ fileHash: HASH });
    expect([first.importId, second.importId, there.importId]).not.toContain(third.importId);
  });

  it("refuses an eleventh open import, across all the store's locations", async () => {
    const s = shop();
    const other = uuidv7();
    s.v.otherLocationIds = [other];
    const ids: string[] = [];
    for (let i = 0; i < IMPORT_MAX_OPEN; i += 1) {
      ids.push((await s.start({ locationId: i % 2 === 0 ? s.v.locationId : other })).importId);
    }
    await expect(s.start()).rejects.toThrow(refused("CONFLICT"));
    // The one still open for a file is answered all the same, and finishing one makes room.
    await s.discard(must(ids[0]));
    await s.start({ fileHash: HASH });
    expect((await s.start({ fileHash: HASH })).status).toBe("open");
    await expect(s.start()).rejects.toThrow(refused("CONFLICT"));
    // Another store has its own ten.
    const second = s.t.addVendor();
    await expect(
      s.start({ locationId: second.locationId }, s.t.actorOf(second)),
    ).resolves.toMatchObject({ status: "open" });
  });

  it("refuses a location that is not the store's, or outside a manager's", async () => {
    const s = shop();
    await expect(s.start({ locationId: uuidv7() })).rejects.toThrow(refused("NOT_FOUND"));
    const elsewhere = manager(s.t, s.v, [uuidv7()]);
    await expect(s.start({}, elsewhere)).rejects.toThrow(refused("NOT_FOUND"));
    expect(s.t.memory.state.imports).toEqual([]);
  });

  it.each(["pdf", "square"])("refuses %s until it is built", async (source) => {
    const s = shop();
    await expect(s.start({ source })).rejects.toThrow(refused("VALIDATION_FAILED"));
  });
});

describe("who may use the import", () => {
  it("nobody but the owner and managers of an approved store", async () => {
    const s = shop();
    const { importId, items } = await s.drafted([{ name: "Garri", printedPrice: "8.99" }]);
    const item = must(items[0]);
    for (const actor of [
      s.t.actorOf(s.v, { role: "staff" }),
      s.t.actorOf(s.v, { vendorStatus: "paused" }),
    ]) {
      for (const call of [
        () => s.start({}, actor),
        () => s.add(importId, [{ name: "x" }], {}, actor),
        () => s.get(importId, {}, actor),
        () => s.list({}, actor),
        () => s.save(importId, item, {}, actor),
        () => s.publish(importId, [item.itemId], {}, actor),
        () => s.discard(importId, actor),
      ]) {
        await expect(call()).rejects.toThrow(refused("FORBIDDEN"));
      }
    }
    expect(s.products()).toEqual([]);
  });

  it("another store, or a manager of another location, finds nothing", async () => {
    const s = shop();
    const { importId, items } = await s.drafted([{ name: "Garri", printedPrice: "8.99" }]);
    const item = must(items[0]);
    const second = s.t.addVendor();
    for (const actor of [s.t.actorOf(second), manager(s.t, s.v, [uuidv7()])]) {
      for (const call of [
        () => s.add(importId, [{ name: "x" }], {}, actor),
        () => s.get(importId, {}, actor),
        () => s.save(importId, item, {}, actor),
        () => s.publish(importId, [item.itemId], {}, actor),
        () => s.discard(importId, actor),
      ]) {
        await expect(call()).rejects.toThrow(refused("NOT_FOUND"));
      }
      expect((await s.list({}, actor)).items).toEqual([]);
    }
    expect((await s.get(importId)).items).toEqual(items);
    // A manager of this location does all the owner does.
    const mine = manager(s.t, s.v, [s.v.locationId]);
    expect((await s.publish(importId, [item.itemId], {}, mine)).results[0]?.result).toBe("created");
  });

  it("an import past its 30 days is not found, and nothing of it can be published", async () => {
    const s = shop();
    const { importId, items } = await s.drafted([{ name: "Garri", printedPrice: "8.99" }]);
    const item = must(items[0]);
    s.t.advance(IMPORT_DAYS * DAY);
    for (const call of [
      () => s.add(importId, [{ name: "x" }]),
      () => s.get(importId),
      () => s.save(importId, item),
      () => s.publish(importId, [item.itemId]),
      () => s.discard(importId),
    ]) {
      await expect(call()).rejects.toThrow(refused("NOT_FOUND"));
    }
    expect((await s.list()).items).toEqual([]);
    expect(s.products()).toEqual([]);
  });
});

describe("addImportRows", () => {
  it("keeps the rows in order, with what they say and the store's picks for what they do not", async () => {
    const s = shop();
    const { importId } = await s.start();
    expect(
      await s.add(importId, [
        {
          ...{ section: "Épicerie", name: "  Garri\n(white) ", description: "Fine", brand: "Ola" },
          ...{ sizeLabel: "1 kg", unit: "bag", printedPrice: "8,99 $", category: "flour" },
          ...{ taxCategory: "snack_foods", inStock: false, stockQty: 0 },
        },
        { name: "=Plantain", printedPrice: "4.99", brand: "" },
      ]),
    ).toEqual({ importId, accepted: 2, status: "ready" });
    await s.add(importId, [{ name: "Yam", printedPrice: "12" }]);
    const { items, counts } = await s.get(importId);
    expect(items).toEqual([
      {
        ...{ itemId: expect.any(String) as string, position: 1, section: "Épicerie" },
        ...{ kind: "product", name: "Garri (white)", description: "Fine", brand: "Ola" },
        ...{ sizeLabel: "1 kg", unit: "bag", priceCents: 899, printedPrice: "8,99 $" },
        ...{ category: "flour", taxCategory: "snack_foods", inStock: false, stockQty: 0 },
        ...{ flags: [], state: "ready" },
      },
      {
        ...{ itemId: expect.any(String) as string, position: 2, kind: "product" },
        ...{ name: "Plantain", priceCents: 499, printedPrice: "4.99", ...DEFAULTS },
        ...{ flags: [], state: "ready" },
      },
      {
        ...{ itemId: expect.any(String) as string, position: 3, kind: "product" },
        ...{ name: "Yam", priceCents: 1200, printedPrice: "12", ...DEFAULTS },
        ...{ flags: [], state: "ready" },
      },
    ]);
    expect(counts).toEqual({ needsFix: 0, ready: 3, published: 0, dropped: 0 });
  });

  it("the same call again adds nothing", async () => {
    const s = shop();
    const { importId } = await s.start();
    const call = { idempotencyKey: key() };
    const rows = [{ name: "Garri", printedPrice: "8.99" }];
    const first = await s.add(importId, rows, call);
    expect(await s.add(importId, rows, call)).toEqual(first);
    expect((await s.get(importId)).items).toHaveLength(1);
  });

  it("says why a price could not be read, and what a new listing still lacks", async () => {
    const s = shop();
    const { items } = await s.drafted(
      [
        { name: "Goat", printedPrice: "market price" },
        { name: "Jollof", printedPrice: "small 8 / large 12" },
        { name: "Suya", printedPrice: "ask" },
        { name: "Egusi" },
        { printedPrice: "4.99" },
      ],
      { defaults: { category: "groceries" } },
    );
    expect(items.map(({ flags, state, priceCents }) => [flags, state, priceCents])).toEqual([
      [["market_price"], "needs_fix", undefined],
      [["two_prices"], "needs_fix", undefined],
      [["no_price"], "needs_fix", undefined],
      [["no_price"], "needs_fix", undefined],
      // No name and no tax type: nothing to flag, and not ready.
      [[], "needs_fix", 499],
    ]);
  });

  it("cuts a cell to what a draft keeps, flags it, and never reads a price from a cut cell", async () => {
    const s = shop();
    const long = "x".repeat(3000);
    const price = `12.99${" or 14.99".repeat(20)}`;
    const { items } = await s.drafted([
      { name: long, printedPrice: "4.99" },
      { name: "Rice", description: long, printedPrice: "4.99" },
      { name: "Beans", sizeLabel: "y".repeat(41), printedPrice: "4.99" },
      { name: "Yam", printedPrice: price },
      // Half a character at the cut would be refused by the database for ever.
      { name: `${"a".repeat(299)}\u{1f35a}`, printedPrice: "4.99" },
      // A heading is not a listing's text: it is shortened and nobody has to mend it.
      { name: "Oil", section: long, printedPrice: "4.99" },
    ]);
    expect(items.map(({ flags }) => flags)).toEqual([
      ["too_long"],
      ["too_long"],
      ["too_long"],
      ["no_price"],
      ["too_long"],
      [],
    ]);
    expect(items[0]?.name).toHaveLength(300);
    expect(items[1]?.description).toHaveLength(2000);
    expect(items[3]?.printedPrice).toBe(price.slice(0, 60).trim());
    expect(items[4]?.name).toBe("a".repeat(299));
    expect(items[5]?.section).toHaveLength(300);
  });

  it("takes the import's kind for a row that names none, and refuses cells that do not fit it", async () => {
    const s = shop({ kind: "service" });
    const { importId } = await s.start({ defaults: { kind: "service", category: "hair_salon" } });
    await expect(
      s.add(importId, [{ name: "Silk press" }, { name: "Braids", sizeLabel: "long" }]),
    ).rejects.toThrow(refused("VALIDATION_FAILED"));
    expect((await s.get(importId)).items).toEqual([]);
    // A blank cell says nothing.
    await s.add(importId, [{ name: "Silk press", sizeLabel: "", printedPrice: "85" }]);
    expect((await s.get(importId)).items).toMatchObject([
      // How it is priced is not known, and never guessed: it waits for the store.
      { kind: "service", priceCents: 8500, category: "hair_salon", flags: [], state: "needs_fix" },
    ]);
    expect((await s.get(importId)).items[0]).not.toHaveProperty("taxCategory");
  });

  it("refuses the whole call over 500 items, dropped ones counted", async () => {
    const s = shop();
    const { importId } = await s.start();
    for (let call = 0; call < 5; call += 1) {
      await s.add(
        importId,
        Array.from({ length: call === 4 ? 99 : 100 }, (_, i) => ({ name: `Item ${call}-${i}` })),
      );
    }
    await s.save(importId, must((await s.get(importId)).items[0]), { drop: true });
    await expect(s.add(importId, [{ name: "One" }, { name: "Two" }])).rejects.toThrow(
      refused("CONFLICT"),
    );
    expect(await s.add(importId, [{ name: "One" }])).toMatchObject({ accepted: 1 });
    await expect(s.add(importId, [{ name: "Two" }])).rejects.toThrow(refused("CONFLICT"));
    expect(s.t.memory.state.importItems).toHaveLength(500);
  });

  it("refuses rows for photos, and for an import that is published or thrown away", async () => {
    const s = shop();
    const photo = await s.start({ source: "photo" });
    await expect(s.add(photo.importId, [{ name: "x" }])).rejects.toThrow(
      refused("INVALID_TRANSITION"),
    );
    const done = await s.drafted([{ name: "Garri", printedPrice: "8.99" }]);
    expect((await s.publish(done.importId, [must(done.items[0]).itemId])).status).toBe("published");
    await expect(s.add(done.importId, [{ name: "x" }])).rejects.toThrow(
      refused("INVALID_TRANSITION"),
    );
    const thrown = await s.start();
    await s.discard(thrown.importId);
    await expect(s.add(thrown.importId, [{ name: "x" }])).rejects.toThrow(
      refused("INVALID_TRANSITION"),
    );
  });
});

describe("a price far from what such an item costs", () => {
  const flagsOf = async (s: ReturnType<typeof shop>, rows: Row[]) =>
    (await s.drafted(rows)).items.map(({ flags }) => flags);
  /** More of the file, in whole dollars that are nothing special: its usual price. */
  const ordinary = ["8", "9", "12", "15"].map((printedPrice, i) => ({
    ...{ name: `Ordinary ${i}`, printedPrice },
  }));

  it("in a new store: whole dollars from $100 on, as a till that counts in cents writes 1299", async () => {
    expect(
      await flagsOf(shop(), [
        { name: "Rice", printedPrice: "1299" },
        { name: "Goat", printedPrice: "100" },
        { name: "Yam", printedPrice: "99" },
        { name: "Fridge", printedPrice: "499.99" },
        ...ordinary,
      ]),
    ).toEqual([["unusual_price"], ["unusual_price"], [], [], ...ordinary.map(() => [])]);
  });

  it("with 10 items on its list: whole dollars at ten times its usual price", async () => {
    const s = shop();
    for (let i = 0; i < 10; i += 1) {
      await listProduct(s.t, s.v, { name: `Item ${i}`, priceCents: 500 });
    }
    expect(
      await flagsOf(s, [
        { name: "Rice", printedPrice: "50" },
        { name: "Goat", printedPrice: "49" },
        { name: "Yam", printedPrice: "64.99" },
        ...ordinary,
      ]),
    ).toEqual([["unusual_price"], [], [], ...ordinary.map(() => [])]);
  });

  it("for an item on the list: ten times its own price, or a tenth of it", async () => {
    const s = shop();
    for (const name of ["Up", "Down", "Near", "Dear"]) {
      await listProduct(s.t, s.v, { name, priceCents: name === "Dear" ? 60_000 : 1000 });
    }
    expect(
      await flagsOf(s, [
        { name: "Up", printedPrice: "100.50" },
        { name: "Down", printedPrice: "1.00" },
        { name: "Near", printedPrice: "99.99" },
        { name: "Dear", printedPrice: "650" },
      ]),
    ).toEqual([["unusual_price"], ["unusual_price"], [], []]);
  });

  it("waits until the store says it is right, for that name and price only", async () => {
    const s = shop();
    const { importId, items } = await s.drafted([{ name: "Goat", printedPrice: "150" }]);
    const goat = must(items[0]);
    const right = await s.save(importId, goat, { confirm: ["unusual_price"] });
    expect(right).toMatchObject({ flags: [], state: "ready" });
    // Another field changes nothing about it; another price or name does.
    const more = await s.save(importId, { ...right, description: "Whole" });
    expect(more).toMatchObject({ flags: [], state: "ready", description: "Whole" });
    expect(await s.save(importId, { ...more, priceCents: 20_000 })).toMatchObject({
      flags: ["unusual_price"],
      state: "needs_fix",
    });
    await s.save(importId, { ...more, priceCents: 15_000 }, { confirm: ["unusual_price"] });
    expect(await s.save(importId, { ...more, name: "Goat leg" })).toMatchObject({
      flags: ["unusual_price"],
    });
  });

  it("said ahead, when there is nothing to answer, is not kept for later", async () => {
    const s = shop();
    const { importId, items } = await s.drafted([{ name: "Goat", printedPrice: "15" }]);
    const goat = must(items[0]);
    await s.save(importId, goat, { confirm: ["unusual_price", "duplicate"] });
    await s.add(importId, [{ name: "Goat", printedPrice: "15" }]);
    expect((await s.get(importId)).items.map(({ flags }) => flags)).toEqual([
      ["duplicate"],
      ["duplicate"],
    ]);
  });

  it("does not come back on ready items while the store's own list grows", async () => {
    const s = shop();
    const rows = Array.from({ length: 12 }, (_, i) => ({ name: `Item ${i}`, printedPrice: "5" }));
    const { importId, items } = await s.drafted([...rows, { name: "Goat", printedPrice: "90" }]);
    await s.publish(
      importId,
      items.slice(0, 12).map(({ itemId }) => itemId),
    );
    expect((await s.publish(importId, [must(items[12]).itemId])).results[0]).toMatchObject({
      result: "created",
    });
  });

  describe("a column that looks like cents: its usual whole number is far too high", () => {
    const priced = (prices: string[]) =>
      prices.map((printedPrice, i) => ({ name: `New ${i}`, printedPrice }));
    /** A store with ten listings at $30. */
    const thirty = async () => {
      const s = shop();
      for (let i = 0; i < 10; i += 1) {
        await listProduct(s.t, s.v, { name: `Item ${i}`, priceCents: 3000 });
      }
      return s;
    };

    it("asks about every whole number in it, the small ones too, against the store's list", async () => {
      expect(await flagsOf(await thirty(), priced(["300", "99", "1299"]))).toEqual([
        ["unusual_price"],
        ["unusual_price"],
        ["unusual_price"],
      ]);
      // The usual one is under ten times the store's: the portal's page does not ask either.
      expect(await flagsOf(await thirty(), priced(["250", "99", "1299"]))).toEqual([
        [],
        [],
        ["unusual_price"],
      ]);
    });

    it("in a new store from a usual $100 on; a price with cents is not in it", async () => {
      expect(await flagsOf(shop(), priced(["250", "99", "1 299", "12.99", "$45"]))).toEqual([
        ["unusual_price"],
        ["unusual_price"],
        ["unusual_price"],
        [],
        [],
      ]);
      // Whole dollars that are what the store asks: nothing to answer.
      expect(await flagsOf(shop(), priced(["25", "99", "12"]))).toEqual([[], [], []]);
    });

    it("weighs the whole file, however many calls its rows came in", async () => {
      const s = shop();
      const { importId } = await s.start();
      await s.add(importId, priced(["99"]));
      expect((await s.get(importId)).items[0]).toMatchObject({ flags: [], state: "ready" });
      await s.add(importId, [
        { name: "Rice", printedPrice: "1299" },
        { name: "Goat", printedPrice: "250" },
      ]);
      expect((await s.get(importId)).items.map(({ flags }) => flags)).toEqual([
        ["unusual_price"],
        ["unusual_price"],
        ["unusual_price"],
      ]);
    });

    it("an item is settled by its own price or the store's word, and settles no other", async () => {
      const s = shop();
      const { importId, items } = await s.drafted(priced(["250", "99", "1299"]));
      const [a, b, c] = [must(items[0]), must(items[1]), must(items[2])];
      // The dear ones get their real prices, or go: what the file printed is still in cents.
      expect(await s.save(importId, { ...c, priceCents: 1299 })).toMatchObject({ flags: [] });
      await s.save(importId, a, { drop: true });
      expect(await s.save(importId, b)).toMatchObject({ flags: ["unusual_price"] });
      expect((await s.publish(importId, [b.itemId])).results).toMatchObject([
        { result: "refused", reason: "flagged" },
      ]);
      expect(await s.save(importId, b, { confirm: ["unusual_price"] })).toMatchObject({
        ...{ flags: [], state: "ready" },
      });
    });

    it("an item the store has is weighed against its own price alone", async () => {
      const s = shop();
      await listProduct(s.t, s.v, { name: "New 0", priceCents: 5000 });
      await listProduct(s.t, s.v, { name: "New 1", priceCents: 250 });
      expect(await flagsOf(s, priced(["200", "250", "1299"]))).toEqual([
        [],
        ["unusual_price"],
        ["unusual_price"],
      ]);
    });

    it("says nothing of services in a short list: a trade's $150 is ordinary", async () => {
      const s = shop({ kind: "service" });
      const defaults = { kind: "service", category: "plumbing" };
      const { items } = await s.drafted(priced(["150", "90", "300"]), { defaults });
      expect(items.map(({ flags }) => flags)).toEqual([[], [], []]);
    });
  });

  it("is weighed again when the listing's price has changed since the draft was read", async () => {
    const s = shop();
    const goat = await listProduct(s.t, s.v, { name: "Goat", priceCents: 1000 });
    const { importId, items } = await s.drafted([{ name: "Goat", printedPrice: "12.50" }]);
    const { itemId, matchedProductId, state } = must(items[0]);
    expect([matchedProductId, state]).toEqual([goat, "ready"]);
    s.t.memory.seed((all) => {
      all.products = all.products.map((p) => ({ ...p, priceCents: 100 }));
    });
    expect((await s.publish(importId, [itemId])).results).toEqual([
      { itemId, result: "refused", reason: "flagged" },
    ]);
    expect(s.products()).toMatchObject([{ priceCents: 100 }]);
    await s.save(importId, must(items[0]), { confirm: ["unusual_price"] });
    expect((await s.publish(importId, [itemId])).results).toMatchObject([{ result: "updated" }]);
  });
});

describe("the same name and size twice in the import", () => {
  it("waits on every one of them, and is settled by dropping, renaming or saying it is right", async () => {
    const s = shop();
    const { importId, items } = await s.drafted([
      { name: "Rice", sizeLabel: "2,5 kg", printedPrice: "5.99" },
      { name: "RICE", sizeLabel: "2.5KG", printedPrice: "6.99" },
      { name: "Rice", sizeLabel: "5 kg", printedPrice: "9.99" },
      { name: "Pâte", printedPrice: "3.99" },
      { name: "Pâté", printedPrice: "7.99" },
    ]);
    const flags = async () => (await s.get(importId)).items.map((i) => i.flags.join());
    expect(await flags()).toEqual(["duplicate", "duplicate", "", "", ""]);
    const [first, second] = [must(items[0]), must(items[1])];
    await s.save(importId, second, { drop: true });
    expect(await flags()).toEqual(["", "duplicate", "", "", ""]);
    // It comes back when it is saved, and both wait again.
    await s.save(importId, second);
    expect(await flags()).toEqual(["duplicate", "duplicate", "", "", ""]);
    await s.save(importId, { ...second, name: "Rice (brown)" });
    expect(await flags()).toEqual(["", "", "", "", ""]);
    await s.save(importId, second);
    await s.save(importId, second, { confirm: ["duplicate"] });
    expect(await flags()).toEqual(["duplicate", "", "", "", ""]);
    await s.save(importId, first, { confirm: ["duplicate"] });
    expect(await flags()).toEqual(["", "", "", "", ""]);
  });

  it("two brands, both known, are two items", async () => {
    const s = shop();
    const { items } = await s.drafted([
      { name: "Rice", brand: "Ola", printedPrice: "5.99" },
      { name: "Rice", brand: "Tilda", printedPrice: "6.99" },
    ]);
    expect(items.map(({ flags }) => flags)).toEqual([[], []]);
  });

  it("the store said both are right: each becomes its own listing", async () => {
    const s = shop();
    const { importId, items } = await s.drafted([
      { name: "Rice", printedPrice: "5.99" },
      { name: "Rice", printedPrice: "6.99" },
    ]);
    for (const item of items) await s.save(importId, item, { confirm: ["duplicate"] });
    const out = await s.publish(
      importId,
      items.map(({ itemId }) => itemId),
    );
    expect(out.results.map(({ result }) => result)).toEqual(["created", "created"]);
    expect(s.products().map(({ priceCents }) => priceCents)).toEqual([599, 699]);
  });
});

describe("matching with what the store sells", () => {
  it("is by name and size at that location, whatever the capitals and spaces", async () => {
    const s = shop();
    const there = uuidv7();
    s.v.otherLocationIds = [there];
    const rice = await listProduct(s.t, s.v, { name: "Basmati  Rice", sizeLabel: "2,5 kg" });
    await listProduct(s.t, s.v, { name: "Yam", locationId: there });
    const { items } = await s.drafted([
      { name: "basmati rice", sizeLabel: "2.5kg", printedPrice: "9.99" },
      { name: "Basmati rice", sizeLabel: "5 kg", printedPrice: "9.99" },
      { name: "Basmati rice", printedPrice: "9.99" },
      { name: "Yam", printedPrice: "9.99" },
    ]);
    expect(items.map((i) => i.matchedProductId)).toEqual([rice, undefined, undefined, undefined]);
    // The import's own picks are for new listings: they are not shown on one that exists.
    expect(items[0]).not.toHaveProperty("taxCategory");
    expect(items[1]).toMatchObject(DEFAULTS);
  });

  it("never with another brand, when both are known", async () => {
    const s = shop();
    const ola = await listProduct(s.t, s.v, { name: "Rice", brand: "Ola" });
    const { items } = await s.drafted([
      { name: "Rice", brand: "Tilda", printedPrice: "9.99" },
      { name: "Rice", brand: "OLA", printedPrice: "8.99" },
    ]);
    expect(items.map((i) => i.matchedProductId)).toEqual([undefined, ola]);
  });

  it("takes the listing of its own brand, and one on sale now, before the others", async () => {
    const s = shop();
    await listProduct(s.t, s.v, { name: "Rice", active: false, priceCents: 999 });
    const shown = await listProduct(s.t, s.v, { name: "Rice", priceCents: 500 });
    await listProduct(s.t, s.v, { name: "Oil" });
    const ola = await listProduct(s.t, s.v, { name: "Oil", brand: "Ola" });
    const { items } = await s.drafted([
      { name: "Rice", printedPrice: "9.99" },
      { name: "Oil", brand: "OLA", printedPrice: "8.99" },
    ]);
    expect(items).toMatchObject([
      { matchedProductId: shown, flags: [] },
      { matchedProductId: ola, flags: [] },
    ]);
  });

  describe("when it could be more than one, the store is asked", () => {
    it("an item that fits several listings: which one is shown, and the store says it is right or new", async () => {
      const s = shop();
      const first = await listProduct(s.t, s.v, { name: "Rice", priceCents: 500 });
      const same = await listProduct(s.t, s.v, { name: "Rice", brand: "Ola", priceCents: 999 });
      const { importId, items } = await s.drafted([{ name: "Rice", printedPrice: "9.99" }]);
      const rice = must(items[0]);
      // The one with no brand, as the file has none, goes before one at the same price.
      expect(rice).toMatchObject({
        ...{ matchedProductId: first, flags: ["duplicate"], state: "needs_fix" },
      });
      expect((await s.publish(importId, [rice.itemId])).results).toMatchObject([
        { result: "refused", reason: "flagged" },
      ]);
      const other = await s.save(importId, rice, { newItem: true });
      expect(other).toMatchObject({ flags: [], state: "ready" });
      expect(other).not.toHaveProperty("matchedProductId");
      // Another name, and it is looked for again.
      await s.save(importId, { ...rice, name: "Rice flour" });
      const right = await s.save(importId, rice, { confirm: ["duplicate"] });
      expect(right).toMatchObject({ matchedProductId: first, flags: [], state: "ready" });
      expect((await s.publish(importId, [rice.itemId])).results).toMatchObject([
        { result: "updated", publishedId: first },
      ]);
      expect(s.products().map((p) => [p.id, p.priceCents])).toEqual([
        [first, 999],
        [same, 999],
      ]);
    });

    /** One listing with no brand, and the file's two brands of it. */
    const twoBrands = async () => {
      const s = shop();
      const listed = { name: "Rice", sizeLabel: "5 kg", priceCents: 1900 };
      const rice = await listProduct(s.t, s.v, listed);
      const { importId, items } = await s.drafted([
        { name: "Rice", sizeLabel: "5 kg", brand: "Tilda", printedPrice: "21.99" },
        { name: "Rice", sizeLabel: "5 kg", brand: "Royal", printedPrice: "18.99" },
      ]);
      return { s, rice, importId, tilda: must(items[0]), royal: must(items[1]) };
    };
    const now = async (s: ReturnType<typeof shop>, importId: string) =>
      (await s.get(importId)).items.map((i) => [i.brand, i.matchedProductId, i.flags.join()]);

    it("two brands in the file and none on the listing: neither becomes it by a guess", async () => {
      const { s, rice, importId, tilda, royal } = await twoBrands();
      expect(await now(s, importId)).toEqual([
        ["Tilda", rice, "duplicate"],
        ["Royal", rice, "duplicate"],
      ]);
      const out = await s.publish(importId, [tilda.itemId, royal.itemId]);
      expect(out.results).toMatchObject([{ reason: "flagged" }, { reason: "flagged" }]);
      expect(s.products()).toMatchObject([{ id: rice, priceCents: 1900 }]);
    });

    it("the store says it is the second: the first is a new item, whatever order they go in", async () => {
      const { s, rice, importId, tilda, royal } = await twoBrands();
      await s.save(importId, royal, { confirm: ["duplicate"] });
      expect(await now(s, importId)).toEqual([
        ["Tilda", undefined, ""],
        ["Royal", rice, ""],
      ]);
      const out = await s.publish(importId, [tilda.itemId, royal.itemId]);
      expect(out.results).toMatchObject([
        { result: "created", publishedId: tilda.itemId },
        { result: "updated", publishedId: rice },
      ]);
      expect(s.products().map((p) => [p.id, p.brand, p.priceCents])).toEqual([
        [rice, "Royal", 1899],
        [tilda.itemId, "Tilda", 2199],
      ]);
    });

    it("the store says one is new: it is still asked about the other", async () => {
      const { s, rice, importId, tilda, royal } = await twoBrands();
      await s.save(importId, tilda, { newItem: true });
      expect(await now(s, importId)).toEqual([
        ["Tilda", undefined, ""],
        ["Royal", rice, "duplicate"],
      ]);
      await s.save(importId, royal, { newItem: true });
      const out = await s.publish(importId, [tilda.itemId, royal.itemId]);
      expect(out.results).toMatchObject([{ result: "created" }, { result: "created" }]);
      expect(s.products()).toHaveLength(3);
    });

    it("an answer is of that listing, name, size and brand: once it is gone or they change, the store is asked again", async () => {
      const { s, rice, importId, royal } = await twoBrands();
      const right = await s.save(importId, royal, { confirm: ["duplicate"] });
      const isAsked = { flags: ["duplicate"], state: "needs_fix" };
      expect(await s.save(importId, { ...right, brand: "Basmati King" })).toMatchObject(isAsked);
      await s.save(importId, royal, { confirm: ["duplicate"] });
      // Its listing goes, and there are two others by then.
      s.t.memory.seed((all) => {
        const one = must(all.products.find((p) => p.id === rice));
        all.products = [uuidv7(), uuidv7()].map((id) => ({ ...one, id }));
      });
      expect((await s.publish(importId, [royal.itemId])).results).toMatchObject([
        { result: "refused", reason: "flagged" },
      ]);
    });
  });

  it("the store can say it is a new item, for that name and size", async () => {
    const s = shop();
    const rice = await listProduct(s.t, s.v, { name: "Rice", priceCents: 500 });
    const { importId, items } = await s.drafted([{ name: "Rice", printedPrice: "7.99" }]);
    const other = await s.save(importId, { ...must(items[0]), ...DEFAULTS }, { newItem: true });
    expect(other).not.toHaveProperty("matchedProductId");
    expect(other.state).toBe("ready");
    // Kept while the name and size stay, looked for again when they change.
    expect(await s.save(importId, { ...other, priceCents: 899 })).not.toHaveProperty(
      "matchedProductId",
    );
    await s.save(importId, { ...other, name: "Rice flour" });
    expect(await s.save(importId, other)).toMatchObject({ matchedProductId: rice });
    await s.save(importId, other, { newItem: true });
    const out = await s.publish(importId, [other.itemId]);
    expect(out.results[0]).toMatchObject({ result: "created" });
    expect(s.products().map((p) => [p.id === rice, p.priceCents])).toEqual([
      [true, 500],
      [false, 799],
    ]);
  });
});

describe("saveImportItem", () => {
  it("saves the whole item: what is left out is cleared, what was printed stays", async () => {
    const s = shop();
    const { importId, items } = await s.drafted([
      { name: "Garri", description: "Fine", sizeLabel: "1 kg", printedPrice: "ask" },
    ]);
    const garri = must(items[0]);
    const saved = await s.save(importId, garri, {
      fields: { kind: "product", name: "+Garri  Ijebu", priceCents: 899 },
    });
    expect(saved).toEqual({
      ...{ itemId: garri.itemId, position: 1, kind: "product", name: "Garri Ijebu" },
      ...{ priceCents: 899, printedPrice: "ask", ...DEFAULTS, flags: [], state: "ready" },
    });
    expect((await s.get(importId)).items).toEqual([saved]);
    // The price is taken off again: the store has to say it.
    expect(
      await s.save(importId, saved, { fields: { kind: "product", name: "Garri" } }),
    ).toMatchObject({ flags: ["no_price"], state: "needs_fix" });
  });

  it("the same call again answers the same and changes nothing", async () => {
    const s = shop();
    const { importId, items } = await s.drafted([{ name: "Garri", printedPrice: "8.99" }]);
    const over = { idempotencyKey: key() };
    const first = await s.save(importId, { ...must(items[0]), priceCents: 700 }, over);
    await s.save(importId, { ...first, priceCents: 750 });
    expect(await s.save(importId, { ...must(items[0]), priceCents: 700 }, over)).toEqual(first);
    expect((await s.get(importId)).items[0]?.priceCents).toBe(750);
  });

  it("drops an item: never published, nothing left to finish, and back when it is saved", async () => {
    const s = shop();
    const { importId, items } = await s.drafted([
      { name: "Garri", printedPrice: "8.99" },
      { name: "Yam", printedPrice: "ask" },
    ]);
    const [garri, yam] = [must(items[0]), must(items[1])];
    expect(await s.save(importId, yam, { drop: true })).toMatchObject({ state: "dropped" });
    expect((await s.publish(importId, [yam.itemId])).results).toEqual([
      { itemId: yam.itemId, result: "refused", reason: "dropped" },
    ]);
    expect((await s.publish(importId, [garri.itemId])).status).toBe("published");
    expect((await s.list()).items).toEqual([]);
    expect(await s.save(importId, { ...yam, priceCents: 450 })).toMatchObject({ state: "ready" });
    expect((await s.get(importId)).status).toBe("ready");
    expect((await s.publish(importId, [yam.itemId])).status).toBe("published");
  });

  it("refuses an item that is a listing now, and one that is not in this import", async () => {
    const s = shop();
    const { importId, items } = await s.drafted([{ name: "Garri", printedPrice: "8.99" }]);
    const garri = must(items[0]);
    const other = await s.drafted([{ name: "Yam", printedPrice: "8.99" }]);
    await expect(s.save(importId, must(other.items[0]))).rejects.toThrow(refused("NOT_FOUND"));
    await s.publish(importId, [garri.itemId]);
    await expect(s.save(importId, garri)).rejects.toThrow(refused("INVALID_TRANSITION"));
    await expect(s.save(importId, garri, { drop: true })).rejects.toThrow(
      refused("INVALID_TRANSITION"),
    );
  });
});

describe("publishImport", () => {
  it("lists a new product as a typed one: active, in stock, queued for search", async () => {
    const s = shop();
    const { importId, items } = await s.drafted([
      { name: "Garri", sizeLabel: "1 kg", printedPrice: "8.99" },
      { name: "Yam", printedPrice: "4.99", stockQty: 0 },
    ]);
    const ids = items.map(({ itemId }) => itemId);
    const out = await s.publish(importId, ids);
    expect(out).toEqual({
      ...{ importId, status: "published" },
      results: ids.map((itemId) => ({
        ...{ itemId, result: "created", publishedId: expect.any(String) as string },
      })),
    });
    expect(s.products()).toMatchObject([
      {
        ...{ vendorId: s.v.vendorId, locationId: s.v.locationId, name: "Garri", sizeLabel: "1 kg" },
        ...{ priceCents: 899, ...DEFAULTS, inStock: true, active: true, imageKeys: [] },
      },
      // A count of none is sold out, unless the file says otherwise.
      { name: "Yam", inStock: false, stockQty: 0 },
    ]);
    const published = (await s.get(importId)).items;
    expect(published.map((i) => [i.state, i.publishedId])).toEqual(
      s.products().map((p) => ["published", p.id]),
    );
    expect(s.t.memory.state.jobs.map((j) => j.entityId)).toEqual(s.products().map((p) => p.id));
  });

  it("the same call again, or another call for the same items, lists nothing twice", async () => {
    const s = shop();
    const { importId, items } = await s.drafted([{ name: "Garri", printedPrice: "8.99" }]);
    const { itemId } = must(items[0]);
    const over = { idempotencyKey: key() };
    const first = await s.publish(importId, [itemId], over);
    expect(await s.publish(importId, [itemId], over)).toEqual(first);
    const [product] = s.products();
    expect((await s.publish(importId, [itemId])).results).toEqual([
      { itemId, result: "unchanged", publishedId: must(product).id },
    ]);
    expect(s.products()).toEqual([product]);
  });

  it("the same list from two imports is listed once", async () => {
    const s = shop();
    const rows = [
      { name: "Garri", printedPrice: "8.99" },
      { name: "Yam", printedPrice: "4.99" },
    ];
    const one = await s.drafted(rows);
    const two = await s.drafted(rows);
    await s.publish(
      one.importId,
      one.items.map((i) => i.itemId),
    );
    const out = await s.publish(
      two.importId,
      two.items.map((i) => i.itemId),
    );
    expect(out.results.map((r) => r.result)).toEqual(["unchanged", "unchanged"]);
    expect(out.status).toBe("published");
    expect(s.products()).toHaveLength(2);
  });

  it("an update changes only what the draft holds, never by the import's own picks", async () => {
    const s = shop();
    const listed = {
      ...{ name: "Garri (white)", description: "Fine", brand: "Ola", unit: "bag" },
      ...{ category: "flour", taxCategory: "prepared_food", stockQty: 3, inStock: false },
      ...{ priceCents: 899, salePriceCents: 500, saleEndsAt: "2027-01-01T00:00:00.000Z" },
    };
    const productId = await listProduct(s.t, s.v, listed);
    s.t.memory.seed((state) => {
      state.products = state.products.map((p) => ({ ...p, imageKeys: ["one.jpg"] }));
    });
    const before = must(s.products()[0]);
    const { importId, items } = await s.drafted([
      { name: "GARRI (WHITE)", printedPrice: "9.99" },
      { name: "Yam", printedPrice: "4.99" },
    ]);
    const garri = must(items[0]);
    expect(garri.matchedProductId).toBe(productId);
    s.t.advance(1000);
    const out = await s.publish(importId, [garri.itemId]);
    expect(out.results).toEqual([
      { itemId: garri.itemId, result: "updated", publishedId: productId },
    ]);
    expect(out.status).toBe("ready");
    expect(s.products()).toEqual([{ ...before, priceCents: 999, updatedAt: new Date(s.t.now()) }]);
  });

  it("an item saved back as it was shown does not carry the import's picks onto a listing", async () => {
    const s = shop();
    const garri = await listProduct(s.t, s.v, { name: "Garri", taxCategory: "prepared_food" });
    const { importId, items } = await s.drafted([{ name: "Gari", printedPrice: "9.99" }]);
    // Shown with the import's tax type, renamed to one the store has.
    const fixed = await s.save(importId, { ...must(items[0]), name: "Garri" });
    expect(fixed).toMatchObject({ matchedProductId: garri, state: "ready" });
    await s.publish(importId, [fixed.itemId]);
    expect(s.products()).toMatchObject([{ priceCents: 999, taxCategory: "prepared_food" }]);
    // What the store picks for this item itself is its own word.
    const again = await s.drafted([{ name: "Garri", printedPrice: "9.99" }]);
    const { itemId } = await s.save(again.importId, { ...must(again.items[0]), category: "flour" });
    expect((await s.publish(again.importId, [itemId])).results[0]).toMatchObject({
      result: "updated",
    });
    expect(s.products()).toMatchObject([{ category: "flour", taxCategory: "prepared_food" }]);
  });

  it("nor when the listing appeared after the page was read, or the item had another one", async () => {
    const s = shop();
    const { importId, items } = await s.drafted([
      { name: "Garri", printedPrice: "9.99" },
      { name: "Yam", printedPrice: "4.99" },
    ]);
    const [garri, yam] = [must(items[0]), must(items[1])];
    const kept = { category: "flour", taxCategory: "prepared_food" };
    await listProduct(s.t, s.v, { name: "Garri", ...kept });
    // Another device saves the other item, which finds the listing for this one.
    await s.save(importId, yam);
    expect((await s.get(importId)).items[0]).toHaveProperty("matchedProductId");
    // This page still shows the import's picks, and sends them back.
    await s.save(importId, { ...garri, priceCents: 950 });
    // Renamed away and back again, with the picks it is shown in between.
    const away = await s.save(importId, { ...garri, ...DEFAULTS, name: "Garri (red)" });
    expect(away).toMatchObject(DEFAULTS);
    await s.save(importId, { ...away, name: "Garri", priceCents: 950 });
    expect((await s.publish(importId, [garri.itemId])).results).toMatchObject([
      { result: "updated" },
    ]);
    expect(s.products()).toMatchObject([{ priceCents: 950, ...kept }]);
  });

  it("a count of 0 sells a listing out, as it does a new one, and is said", async () => {
    const s = shop();
    const yam = await listProduct(s.t, s.v, { name: "Yam", priceCents: 499 });
    await listProduct(s.t, s.v, { name: "Goat", priceCents: 499, stockQty: 0 });
    await listProduct(s.t, s.v, { name: "Oil", priceCents: 499 });
    const { importId, items } = await s.drafted([
      { name: "Yam", stockQty: 0 },
      { name: "Goat", stockQty: 0 },
      { name: "Oil", stockQty: 0, inStock: true },
      { name: "Garri", printedPrice: "8.99", stockQty: 0 },
    ]);
    // A row without a price waits for one: here the one the store has already.
    for (const item of items.slice(0, 3)) await s.save(importId, { ...item, priceCents: 499 });
    const out = await s.publish(
      importId,
      items.map(({ itemId }) => itemId),
    );
    expect(out.results.map(({ result }) => result)).toEqual([
      ...["updated", "updated", "updated", "created"],
    ]);
    expect(s.products().map((p) => [p.name, p.stockQty, p.inStock])).toEqual([
      ["Yam", 0, false],
      ["Goat", 0, false],
      ["Oil", 0, true],
      ["Garri", 0, false],
    ]);
    expect(
      s.t.events(catalogueQuotesEvents["stock.changed"].type).map(({ data }) => data),
    ).toMatchObject([{ productId: yam, inStock: false }, { inStock: false }]);
  });

  it("says `stock.changed` when a file puts a product back in stock", async () => {
    const s = shop();
    const productId = await listProduct(s.t, s.v, { name: "Garri", inStock: false });
    const { importId, items } = await s.drafted([
      { name: "Garri", printedPrice: "8.99", inStock: true },
    ]);
    await s.publish(importId, [must(items[0]).itemId]);
    expect(s.t.events(catalogueQuotesEvents["stock.changed"].type)).toMatchObject([
      { data: { productId, vendorId: s.v.vendorId, inStock: true } },
    ]);
  });

  it("one refused never stops the others, and each says why, in the order asked", async () => {
    const s = shop();
    await listProduct(s.t, s.v, { name: "Oil", priceCents: 1500, salePriceCents: 1200 });
    const { importId, items } = await s.drafted(
      [
        { name: "Goat", printedPrice: "market price" },
        { name: "Yam", printedPrice: "4.99" },
        { name: "Oil", printedPrice: "12.00" },
        { name: "Garri", printedPrice: "8.99", taxCategory: "basic_grocery" },
      ],
      { defaults: { category: "groceries" } },
    );
    const ids = items.map(({ itemId }) => itemId);
    const stranger = uuidv7();
    const out = await s.publish(importId, [stranger, ...ids]);
    expect(out.results).toEqual([
      { itemId: stranger, result: "refused", reason: "not_found" },
      { itemId: ids[0], result: "refused", reason: "flagged" },
      { itemId: ids[1], result: "refused", reason: "incomplete" },
      { itemId: ids[2], result: "refused", reason: "sale_price" },
      { itemId: ids[3], result: "created", publishedId: expect.any(String) as string },
    ]);
    expect(out.status).toBe("ready");
    expect(s.products().map((p) => [p.name, p.priceCents])).toEqual([
      ["Oil", 1500],
      ["Garri", 899],
    ]);
  });

  it("looks at the store's list again: what it matched may be gone, or be there now", async () => {
    const s = shop();
    const yam = await listProduct(s.t, s.v, { name: "Yam", priceCents: 300 });
    const { importId, items } = await s.drafted([
      { name: "Yam", printedPrice: "4.99" },
      { name: "Garri", printedPrice: "8.99" },
    ]);
    // Yam is renamed and Garri typed in, on another device, before this one publishes.
    await s.t.h.upsertProduct(
      {
        ...{ actor: s.owner, productId: yam, idempotencyKey: key() },
        ...productInput(s.v, { name: "Yam flour", priceCents: 300 }),
      },
      meta(),
    );
    const garri = await listProduct(s.t, s.v, { name: "Garri", priceCents: 800 });
    const out = await s.publish(
      importId,
      items.map(({ itemId }) => itemId),
    );
    expect(out.results).toMatchObject([
      { result: "created" },
      { result: "updated", publishedId: garri },
    ]);
    expect(s.products().map((p) => [p.name, p.priceCents])).toEqual([
      ["Yam flour", 300],
      ["Garri", 899],
      ["Yam", 499],
    ]);
  });

  it("a far price against a listing found only now waits for the store", async () => {
    const s = shop();
    const { importId, items } = await s.drafted([{ name: "Goat", printedPrice: "99.50" }]);
    await listProduct(s.t, s.v, { name: "Goat", priceCents: 900 });
    const { itemId } = must(items[0]);
    expect((await s.publish(importId, [itemId])).results).toEqual([
      { itemId, result: "refused", reason: "flagged" },
    ]);
    expect((await s.get(importId)).items).toMatchObject([
      { flags: ["unusual_price"], state: "needs_fix" },
    ]);
    expect(s.products()).toMatchObject([{ priceCents: 900 }]);
  });

  it("refuses an import the store threw away", async () => {
    const s = shop();
    const { importId, items } = await s.drafted([{ name: "Garri", printedPrice: "8.99" }]);
    await s.discard(importId);
    await expect(s.publish(importId, [must(items[0]).itemId])).rejects.toThrow(
      refused("INVALID_TRANSITION"),
    );
  });

  it("nothing is kept of a call that fails half way", async () => {
    const s = shop();
    const { importId, items } = await s.drafted([
      { name: "Garri", printedPrice: "8.99" },
      { name: "Yam", printedPrice: "4.99" },
    ]);
    const ids = items.map(({ itemId }) => itemId);
    const over = { idempotencyKey: key() };
    s.t.memory.failOn("insertProduct", 2);
    await expect(s.publish(importId, ids, over)).rejects.toThrow(refused("UNAVAILABLE"));
    expect(s.products()).toEqual([]);
    expect((await s.get(importId)).items.map(({ state }) => state)).toEqual(["ready", "ready"]);
    expect((await s.publish(importId, ids, over)).results.map(({ result }) => result)).toEqual([
      "created",
      "created",
    ]);
    expect(s.products()).toHaveLength(2);
  });
});

describe("services in an import", () => {
  const priced = { pricingType: "fixed", calloutFeeCents: 0 };
  const salon = async (rows: Row[]) => {
    const s = shop({ kind: "service" });
    const { importId } = await s.start({ defaults: { kind: "service", category: "hair_salon" } });
    await s.add(importId, rows);
    return { s, importId, items: (await s.get(importId)).items };
  };

  it("are ready once the store says how they are priced, and are listed as typed ones", async () => {
    const { s, importId, items } = await salon([
      { name: "Silk press", printedPrice: "185" },
      { name: "Braids", printedPrice: "ask" },
      { name: "Trim", printedPrice: "ask" },
    ]);
    const [press, braids, trim] = items.map((item) => must(item));
    const saved = await s.save(importId, must(press), {
      fields: { ...fieldsOf(must(press)), ...priced },
    });
    expect(saved).toMatchObject({ flags: [], state: "ready" });
    // A quote or an hourly rate needs no price; an hourly one needs its rate.
    expect(
      await s.save(importId, must(braids), {
        fields: { kind: "service", name: "Braids", pricingType: "quote", calloutFeeCents: 0 },
      }),
    ).toMatchObject({ flags: [], state: "ready", category: "hair_salon" });
    const hourly = { kind: "service", name: "Trim", pricingType: "hourly", calloutFeeCents: 0 };
    expect(await s.save(importId, must(trim), { fields: hourly })).toMatchObject({
      ...{ flags: [], state: "needs_fix" },
    });
    await s.save(importId, must(trim), { fields: { ...hourly, hourlyRateCents: 6000 } });
    const out = await s.publish(
      importId,
      items.map(({ itemId }) => itemId),
    );
    expect(out.results.map(({ result }) => result)).toEqual(["created", "created", "created"]);
    expect(s.t.memory.state.services).toMatchObject([
      { name: "Silk press", category: "hair_salon", ...priced, priceCents: 18_500, active: true },
      { name: "Braids", pricingType: "quote" },
      { name: "Trim", pricingType: "hourly", hourlyRateCents: 6000 },
    ]);
    expect(s.t.memory.state.jobs.map((j) => j.entity)).toEqual(["service", "service", "service"]);
  });

  it("one the store has already, the same, is listed once; another price waits for the store", async () => {
    const { s, importId, items } = await salon([
      { name: "Silk press", printedPrice: "85" },
      { name: "Braids", printedPrice: "120" },
    ]);
    for (const [name, priceCents] of [
      ["silk press", 8500],
      ["Braids", 9000],
    ] as const) {
      await s.t.h.upsertService(
        {
          ...{ actor: s.owner, category: "hair_salon", name, priceCents, ...priced },
          idempotencyKey: key(),
        },
        meta(),
      );
    }
    const [press, braids] = items.map((item) => must(item));
    const said = (item: Item, over: Row = {}) =>
      s.save(importId, item, { fields: { ...fieldsOf(item), ...priced }, ...over });
    expect(await said(must(press))).toMatchObject({ flags: [], state: "ready" });
    expect(await said(must(braids))).toMatchObject({ flags: ["duplicate"], state: "needs_fix" });
    expect((await s.publish(importId, [must(press).itemId])).results[0]?.result).toBe("unchanged");
    expect(s.t.memory.state.services).toHaveLength(2);
    // "This is right": both stay on the list.
    expect(await said(must(braids), { confirm: ["duplicate"] })).toMatchObject({ state: "ready" });
    expect((await s.publish(importId, [must(braids).itemId])).results[0]?.result).toBe("created");
    expect(s.t.memory.state.services.map((v) => v.priceCents)).toEqual([8500, 9000, 12_000]);
  });
});

describe("getImport and listImports", () => {
  it("pages by position, one state at a time if asked", async () => {
    const s = shop();
    const { importId } = await s.start();
    await s.add(
      importId,
      Array.from({ length: 60 }, (_, i) => ({
        name: `Item ${i + 1}`,
        ...(i % 2 === 0 ? { printedPrice: "4.99" } : {}),
      })),
    );
    const first = await s.get(importId);
    expect(first.items.map((i) => i.position)).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
    expect(first.counts).toEqual({ needsFix: 30, ready: 30, published: 0, dropped: 0 });
    const page = { limit: 50, cursor: must(first.nextCursor) };
    const second = await s.get(importId, { page });
    expect(second.items.map((i) => i.position)).toEqual([51, 52, 53, 54, 55, 56, 57, 58, 59, 60]);
    expect(second).not.toHaveProperty("nextCursor");
    const waiting = await s.get(importId, { state: "needs_fix", page: { limit: 20 } });
    expect(waiting.items.map((i) => i.position)).toEqual(
      Array.from({ length: 20 }, (_, i) => 2 * (i + 1)),
    );
    const rest = { state: "needs_fix", page: { limit: 20, cursor: must(waiting.nextCursor) } };
    expect((await s.get(importId, rest)).items).toHaveLength(10);
    await expect(s.get(importId, { page: { cursor: "bm90IGEgY3Vyc29y" } })).rejects.toThrow(
      refused("VALIDATION_FAILED"),
    );
  });

  it("lists what is still to finish, the newest first, a manager's own locations only", async () => {
    const s = shop();
    const there = uuidv7();
    s.v.otherLocationIds = [there];
    const ids: string[] = [];
    for (const locationId of [s.v.locationId, there, s.v.locationId, s.v.locationId]) {
      s.t.advance(1000);
      ids.push((await s.start({ locationId })).importId);
    }
    const [one, two, three, four] = ids;
    await s.add(must(three), [{ name: "Garri", printedPrice: "8.99" }]);
    await s.discard(must(four));
    const all = await s.list();
    expect(all.items.map((i) => i.importId)).toEqual([three, two, one]);
    expect(all.items[0]).toMatchObject({ status: "ready", counts: { ready: 1, needsFix: 0 } });
    const mine = await s.list({}, manager(s.t, s.v, [there]));
    expect(mine.items.map((i) => i.importId)).toEqual([two]);
    const first = await s.list({ page: { limit: 2 } });
    expect(first.items.map((i) => i.importId)).toEqual([three, two]);
    const next = await s.list({ page: { limit: 2, cursor: must(first.nextCursor) } });
    expect(next.items.map((i) => i.importId)).toEqual([one]);
    expect(next).not.toHaveProperty("nextCursor");
  });
});

describe("discardImport", () => {
  it("deletes the drafts, keeps what was published, and says so again when asked again", async () => {
    const s = shop();
    const { importId, items } = await s.drafted([
      { name: "Garri", printedPrice: "8.99" },
      { name: "Yam", printedPrice: "4.99" },
    ]);
    await s.publish(importId, [must(items[0]).itemId]);
    expect(await s.discard(importId)).toEqual({ importId, status: "discarded" });
    expect(await s.discard(importId)).toEqual({ importId, status: "discarded" });
    expect(s.t.memory.state.importItems).toEqual([]);
    expect(s.products()).toHaveLength(1);
    expect(await s.get(importId)).toMatchObject({ status: "discarded", items: [] });
    await expect(s.save(importId, must(items[1]))).rejects.toThrow(refused("NOT_FOUND"));
  });
});

describe("the clean-up every minute", () => {
  it("deletes imports past their 30 days with their items, whatever became of the store", async () => {
    const s = shop();
    const { importId } = await s.drafted([{ name: "Garri", printedPrice: "8.99" }]);
    s.t.advance(DAY);
    const later = await s.drafted([{ name: "Yam", printedPrice: "4.99" }]);
    s.t.memory.seed((state) => {
      state.vendors.set(s.v.vendorId, { kind: "product", status: "closed", at: s.t.now() });
    });
    s.t.advance((IMPORT_DAYS - 1) * DAY - 1);
    await s.t.h.runMinute(uuidv7());
    expect(s.t.memory.state.imports.map((i) => i.id)).toEqual([importId, later.importId]);
    s.t.advance(1);
    await s.t.h.runMinute(uuidv7());
    expect(s.t.memory.state.imports.map((i) => i.id)).toEqual([later.importId]);
    expect(s.t.memory.state.importItems.map((i) => i.importId)).toEqual([later.importId]);
  });

  it("one that cannot be deleted never stops the others, however many wait behind it", async () => {
    const s = shop();
    s.t.memory.seed((state) => {
      for (let i = 0; i < 130; i += 1) {
        const id = uuidv7(s.t.now() + i);
        const at = new Date(s.t.now() - 1000 + i);
        state.imports.push({
          ...{ id, vendorId: s.v.vendorId, locationId: s.v.locationId, source: "csv" },
          ...{ status: "open", defaultKind: "product", createdAt: at, expiresAt: at },
        });
      }
    });
    const bad = s.t.memory.state.imports.slice(0, 60).map((i) => i.id);
    s.t.memory.failFor("deleteImport", bad);
    await s.t.h.runMinute(uuidv7());
    expect(s.t.memory.state.imports.map((i) => i.id)).toEqual(bad);
    expect(s.t.lines.filter((line) => line.includes("import_not_deleted"))).toHaveLength(60);
  });

  it("one that can never be deleted is tried once an hour, and named at error level (D-252)", async () => {
    const s = shop();
    const { importId } = await s.drafted([{ name: "Garri", printedPrice: "8.99" }]);
    s.t.advance(IMPORT_DAYS * DAY);
    s.t.memory.failFor("deleteImport", [importId]);
    const failures = () =>
      s.t.lines
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .filter((line) => line["message"] === "import_not_deleted")
        .map((line) => [line["level"], line["importId"]]);
    for (let i = 0; i < 120; i += 1) {
      await s.t.h.runMinute(uuidv7());
      s.t.advance(MINUTE);
    }
    expect(failures()).toEqual(Array.from({ length: 2 }, () => ["error", importId]));
    expect([...s.t.memory.state.keyed.keys()].map((k) => k.split(":")[0])).toContain(
      "jobExpireImport",
    );
    s.t.memory.failFor("deleteImport", []);
    await s.t.h.runMinute(uuidv7());
    expect(s.t.memory.state.imports).toEqual([]);
  });

  it("a run looks at 1,600 at most, however many have no try left (D-252)", async () => {
    const s = shop();
    let looked = 0;
    const tx = s.t.deps.store.tx.bind(s.t.deps.store);
    s.t.deps.store.tx = (actor, work, access) =>
      tx(
        actor,
        (q) =>
          work({
            ...q,
            // 5,000 of them, and every try of this hour is used.
            expiredImports: (_now, _after, limit) => {
              const n = Math.min(limit, 5_000 - looked);
              looked += n;
              return Promise.resolve(
                Array.from({ length: n }, () => ({ id: uuidv7(), expiresAt: new Date(0) })),
              );
            },
            keyed: () => Promise.resolve({ requestHash: "", response: {} }),
            keyedAmong: (_method, keys) => Promise.resolve([...keys]),
          }),
        access,
      );
    await s.t.h.runMinute(uuidv7());
    expect(looked).toBe(1_600);
  });
});

describe("words for age-restricted goods", () => {
  /** Made up for these tests: the list itself is not approved, and ships empty. */
  const restricted: RestrictedWords = { words: ["beer", "gin"], safe: ["root beer"] };
  const said = (s: ReturnType<typeof shop>) =>
    s.t.memory.state.mistaken.map(({ word, itemName, staffId, listingId }) => ({
      ...{ word, itemName, staffId, listingId },
    }));

  it("hold an imported item back, with no word that did not match taken for an answer", async () => {
    const s = shop({ restricted });
    const { importId, items } = await s.drafted([
      { name: "Beer bread", description: "With gin", printedPrice: "8.99" },
      { name: "Root beer", printedPrice: "2.99" },
      { name: "Ginger", printedPrice: "1.99" },
    ]);
    const bread = must(items[0]);
    expect(items.map((i) => [i.flags, i.restrictedWords, i.state])).toEqual([
      [["restricted_word"], ["beer", "gin"], "needs_fix"],
      [[], undefined, "ready"],
      [[], undefined, "ready"],
    ]);
    expect((await s.publish(importId, [bread.itemId])).results).toEqual([
      { itemId: bread.itemId, result: "refused", reason: "flagged" },
    ]);
    await expect(s.save(importId, bread, { mistakenWords: ["beer", "vodka"] })).rejects.toThrow(
      refused("VALIDATION_FAILED"),
    );
    expect(said(s)).toEqual([]);
    // Every word that holds it has to be named, and nothing else lifts it.
    const half = await s.save(importId, bread, { mistakenWords: ["beer"], confirm: ["duplicate"] });
    expect(half).toMatchObject({ flags: ["restricted_word"], restrictedWords: ["gin"] });
    const free = await s.save(importId, bread, { mistakenWords: ["gin"] });
    expect(free).toMatchObject({ flags: [], state: "ready" });
    expect(free).not.toHaveProperty("restrictedWords");
  });

  it("the answer is kept with who, when and the name, and holds for the listing it becomes", async () => {
    const s = shop({ restricted });
    const { importId, items } = await s.drafted([{ name: "Beer bread", printedPrice: "8.99" }]);
    const bread = must(items[0]);
    await s.save(importId, bread, { mistakenWords: ["beer"] });
    expect(s.t.memory.state.mistaken).toEqual([
      {
        ...{ id: expect.any(String) as string, vendorId: s.v.vendorId, word: "beer" },
        ...{ listingId: bread.itemId, itemName: "Beer bread", staffId: s.owner.id },
        ...{ textKey: expect.stringMatching(/^[0-9a-f]{64}$/) as string },
        saidAt: new Date(s.t.now()),
      },
    ]);
    // A new price asks nothing; another text is checked again; the text it was said of still holds.
    expect(await s.save(importId, { ...bread, priceCents: 950 })).toMatchObject({ flags: [] });
    expect(await s.save(importId, { ...bread, name: "Beer" })).toMatchObject({
      restrictedWords: ["beer"],
    });
    expect(await s.save(importId, bread)).toMatchObject({ flags: [] });
    const out = await s.publish(importId, [bread.itemId]);
    const [result] = out.results;
    const productId = result?.result === "created" ? result.publishedId : "";
    await s.discard(importId);
    const typed = (over: Row) =>
      s.t.h.upsertProduct(
        {
          ...{ actor: s.owner, productId, idempotencyKey: key() },
          ...productInput(s.v, { name: "Beer bread", ...over }),
        },
        meta(),
      );
    await expect(typed({ priceCents: 1100 })).resolves.toMatchObject({ created: false });
    await expect(typed({ name: "Beer" })).rejects.toThrow(refused("RESTRICTED_ITEM"));
    expect(said(s)).toHaveLength(1);
  });

  it("holds for a listing the item changes, whose text is checked as it will be", async () => {
    const s = shop({ restricted });
    // Listed before there was a word list.
    s.t.deps.restricted = { words: [], safe: [] };
    const productId = await listProduct(s.t, s.v, { name: "Bread", description: "Beer dough" });
    s.t.deps.restricted = restricted;
    const { importId, items } = await s.drafted([{ name: "Bread", printedPrice: "9.99" }]);
    const bread = must(items[0]);
    expect(bread).toMatchObject({ matchedProductId: productId, restrictedWords: ["beer"] });
    await s.save(importId, bread, { mistakenWords: ["beer"] });
    expect((await s.publish(importId, [bread.itemId])).results[0]).toMatchObject({
      ...{ result: "updated", publishedId: productId },
    });
    const who = { word: "beer", itemName: "Bread", staffId: s.owner.id };
    expect(said(s)).toEqual([
      { ...who, listingId: bread.itemId },
      { ...who, listingId: productId },
    ]);
    await expect(
      s.t.h.upsertProduct(
        {
          ...{ actor: s.owner, productId, idempotencyKey: key() },
          ...productInput(s.v, { name: "Bread", description: "Beer dough", priceCents: 1200 }),
        },
        meta(),
      ),
    ).resolves.toMatchObject({ productId });
  });

  it("read the brand too, the listing's own where the file names none", async () => {
    const s = shop({ restricted });
    await expect(
      listProduct(s.t, s.v, { name: "Tonic", brand: "Be\u200ber & Co" }),
    ).rejects.toThrow(refused("RESTRICTED_ITEM"));
    s.t.deps.restricted = { words: [], safe: [] };
    await listProduct(s.t, s.v, { name: "Tonic", brand: "Beer & Co" });
    s.t.deps.restricted = restricted;
    const { items } = await s.drafted([
      { name: "Tonic", printedPrice: "8.99" },
      { name: "Crisps", brand: "Beer & Co", printedPrice: "2.99" },
      { name: "Soda", brand: "Fizz", printedPrice: "1.99" },
    ]);
    expect(items.map((i) => i.restrictedWords)).toEqual([["beer"], ["beer"], undefined]);
  });

  it("ten of them are said at a time, and the rest once those are settled", async () => {
    const words = Array.from({ length: 12 }, (_, i) => `drink ${"abcdefghijkl"[i] ?? ""}`);
    const s = shop({ restricted: { words, safe: [] } });
    const { importId, items } = await s.drafted([{ name: words.join(", "), printedPrice: "8.99" }]);
    const all = must(items[0]);
    expect(all.restrictedWords).toEqual(words.slice(0, 10));
    expect(s.t.memory.state.importItems[0]?.restrictedWords).toEqual(words.slice(0, 10));
    const left = await s.save(importId, all, { mistakenWords: words.slice(0, 10) });
    expect(left.restrictedWords).toEqual(words.slice(10));
  });

  it("hold a typed product back, and nothing is saved", async () => {
    const s = shop({ restricted });
    const send = (over: Row) =>
      s.t.h.upsertProduct(
        { actor: s.owner, ...productInput(s.v, over), idempotencyKey: key() },
        meta(),
      );
    await expect(send({ name: "Craft beers" })).rejects.toThrow(refused("RESTRICTED_ITEM"));
    await expect(send({ name: "Bread", mistakenWords: ["beer"] })).rejects.toThrow(
      refused("VALIDATION_FAILED"),
    );
    expect(s.products()).toEqual([]);
    expect(said(s)).toEqual([]);
    const made = (await send({ name: "Beer bread", mistakenWords: ["beer"] })) as {
      productId: string;
    };
    expect(said(s)).toEqual([
      {
        ...{ word: "beer", itemName: "Beer bread", staffId: s.owner.id },
        listingId: made.productId,
      },
    ]);
    // Said of one item: the next one with the same words is asked about again.
    await expect(send({ name: "Beer bread" })).rejects.toThrow(refused("RESTRICTED_ITEM"));
  });

  it("hold back a file of the older upload, naming its row", async () => {
    const s = shop({ restricted });
    const csv = [
      "name,category,priceCents,taxCategory,inStock",
      "Garri,groceries,899,basic_grocery,true",
      "Beer,groceries,899,basic_grocery,true",
    ].join("\n");
    const upload = {
      ...{ actor: s.owner, locationId: s.v.locationId, format: "csv", contentBase64: btoa(csv) },
      idempotencyKey: key(),
    };
    expect(await s.t.h.bulkUpload(upload, meta())).toMatchObject({
      ...{ applied: false, created: 0, errors: [{ row: 3, field: "name" }] },
    });
    expect(s.products()).toEqual([]);
  });

  it("with the list empty, as it ships, hold nothing back; an answer has nothing to answer", async () => {
    const s = shop();
    const { importId, items } = await s.drafted([{ name: "Beer", printedPrice: "8.99" }]);
    expect(items).toMatchObject([{ flags: [], state: "ready" }]);
    await expect(s.save(importId, must(items[0]), { mistakenWords: ["beer"] })).rejects.toThrow(
      refused("VALIDATION_FAILED"),
    );
    expect((await s.publish(importId, [must(items[0]).itemId])).results[0]?.result).toBe("created");
    await expect(listProduct(s.t, s.v, { name: "Gin" })).resolves.toEqual(expect.any(String));
    await expect(
      s.t.h.upsertProduct(
        {
          ...{ actor: s.owner, idempotencyKey: key(), mistakenWords: ["beer"] },
          ...productInput(s.v, { name: "Beer" }),
        },
        meta(),
      ),
    ).rejects.toThrow(refused("VALIDATION_FAILED"));
  });
});

/** Reading a photo is a later step: its input is checked, then refused, and nothing is touched. */
describe("addImportPage, not built", () => {
  it("answers UNAVAILABLE, reading and writing nothing", async () => {
    const t = setup();
    const examples = must(RPC_FIXTURES["catalogue-quotes-service"]?.["addImportPage"]);
    await expect(t.h.addImportPage(must(examples.input.valid[0]), meta())).rejects.toMatchObject({
      code: "UNAVAILABLE",
      status: 503,
    });
    await expect(t.h.addImportPage({}, meta())).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
    });
    expect(t.memory.actors).toEqual([]);
    expect(t.pictures.calls).toBe(0);
    expect(t.photos.files.size).toBe(0);
  });
});
