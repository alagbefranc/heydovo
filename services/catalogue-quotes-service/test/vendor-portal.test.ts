import { describe, expect, it } from "vitest";

import { uuidv7 } from "../src/lib/ids";
import { HOUR, key, listProduct, meta, must, productInput, setup } from "./helpers";
import type { FakeVendor, Setup } from "./helpers";

/**
 * What the vendor portal's Products and services pages need (D-209): an owner acts on every
 * location of its own store, one listing read in full for editing, and a stock switch staff may use.
 */

/** The owner as vendor-service's `apply` makes one: with no location of its own on the record. */
const newOwner = (t: Setup, v: FakeVendor) => t.actorOf(v, { locationIds: [] });

describe("an owner acts on every location of its own store (D-209, as D-199)", () => {
  it("adds a product and sees it in the list, though the staff record names no location", async () => {
    const t = setup();
    const v = t.addVendor();
    const actor = newOwner(t, v);
    const { productId } = (await t.h.upsertProduct(
      { actor, ...productInput(v), idempotencyKey: key() },
      meta(),
    )) as { productId: string };
    const list = (await t.h.listVendorProducts({ actor }, meta())) as {
      items: { productId: string }[];
    };
    expect(list.items.map((i) => i.productId)).toEqual([productId]);
  });

  it("edits a product at any of its locations, one by one and by file", async () => {
    const t = setup();
    const storeB = uuidv7();
    const v = t.addVendor({ otherLocationIds: [storeB] });
    const actor = newOwner(t, v);
    const { productId } = (await t.h.upsertProduct(
      { actor, ...productInput(v, { locationId: storeB }), idempotencyKey: key() },
      meta(),
    )) as { productId: string };
    await expect(
      t.h.upsertProduct(
        {
          actor,
          productId,
          ...productInput(v, { locationId: storeB, priceCents: 950 }),
          idempotencyKey: key(),
        },
        meta(),
      ),
    ).resolves.toEqual({ productId, created: false });
    const file = btoa(
      "name,category,priceCents,taxCategory,inStock\nEgusi,groceries,749,grocery,true",
    );
    await expect(
      t.h.bulkUpload(
        { actor, locationId: storeB, format: "csv", contentBase64: file, idempotencyKey: key() },
        meta(),
      ),
    ).resolves.toMatchObject({ applied: true, created: 1 });
  });

  it("another store's location is NOT_FOUND, even one its own staff record names", async () => {
    const t = setup();
    const v = t.addVendor();
    const other = t.addVendor();
    for (const actor of [newOwner(t, v), t.actorOf(v, { locationIds: [other.locationId] })]) {
      await expect(
        t.h.upsertProduct(
          { actor, ...productInput(v, { locationId: other.locationId }), idempotencyKey: key() },
          meta(),
        ),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        t.h.bulkUpload(
          {
            actor,
            locationId: other.locationId,
            format: "csv",
            contentBase64: btoa(
              "name,category,priceCents,taxCategory,inStock\nA,groceries,1,grocery,true",
            ),
            idempotencyKey: key(),
          },
          meta(),
        ),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
    }
    expect(t.memory.state.products).toHaveLength(0);
  });

  it("when vendor-service cannot say whose location it is, nothing is written (UNAVAILABLE)", async () => {
    const t = setup();
    const v = t.addVendor({ profileFails: true });
    await expect(
      t.h.upsertProduct(
        { actor: newOwner(t, v), ...productInput(v), idempotencyKey: key() },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(t.memory.state.products).toHaveLength(0);
    expect(t.memory.state.keyed.size).toBe(0);
  });

  it("a manager stays limited to the locations on their record: with none, nothing", async () => {
    const t = setup();
    const v = t.addVendor();
    await listProduct(t, v);
    const manager = t.actorOf(v, { role: "manager", locationIds: [] });
    await expect(t.h.listVendorProducts({ actor: manager }, meta())).resolves.toEqual({
      items: [],
    });
    await expect(
      t.h.upsertProduct({ actor: manager, ...productInput(v), idempotencyKey: key() }, meta()),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

describe("one listing in full, for editing", () => {
  const everything = (t: Setup) => ({
    description: "Fine white garri",
    brand: "Ola",
    sizeLabel: "2 kg",
    unit: "bag",
    salePriceCents: 799,
    saleStartsAt: new Date(t.now()).toISOString(),
    saleEndsAt: new Date(t.now() + HOUR).toISOString(),
    stockQty: 12,
    active: false,
  });

  it("answers every field upsertProduct writes, so changing one keeps the rest", async () => {
    const t = setup();
    const v = t.addVendor();
    const actor = newOwner(t, v);
    const productId = await listProduct(t, v, everything(t));
    const read = (await t.h.getVendorProduct({ actor, productId }, meta())) as Record<
      string,
      unknown
    >;
    expect(read).toEqual({
      productId,
      ...productInput(v),
      ...everything(t),
      imageKeys: [],
      updatedAt: new Date(t.now()).toISOString(),
    });
    const before = must(t.memory.state.products[0]);
    const { updatedAt: _at, ...listing } = read;
    t.advance(1000);
    await t.h.upsertProduct({ actor, ...listing, priceCents: 950, idempotencyKey: key() }, meta());
    expect(must(t.memory.state.products[0])).toEqual({
      ...before,
      priceCents: 950,
      updatedAt: new Date(t.now()),
    });
  });

  it("a service too", async () => {
    const t = setup();
    const v = t.addVendor({ kind: "service" });
    const actor = newOwner(t, v);
    const service = {
      category: "plumbing",
      name: "Leak repair",
      description: "Taps, joints and burst pipes",
      pricingType: "hourly" as const,
      hourlyRateCents: 9500,
      minHours: 1.5,
      calloutFeeCents: 7500,
      emergencyCalloutFeeCents: 15000,
      afterHoursMultiplierBps: 15000,
      active: true,
    };
    const { serviceId } = (await t.h.upsertService(
      { actor, ...service, idempotencyKey: key() },
      meta(),
    )) as { serviceId: string };
    await expect(t.h.getVendorService({ actor, serviceId }, meta())).resolves.toEqual({
      serviceId,
      ...service,
      updatedAt: new Date(t.now()).toISOString(),
    });
  });

  it("another store's, an unknown one, or one outside a manager's locations is NOT_FOUND", async () => {
    const t = setup();
    const storeB = uuidv7();
    const v = t.addVendor({ otherLocationIds: [storeB] });
    const other = t.addVendor();
    const theirs = await listProduct(t, other);
    const atB = await listProduct(t, v, { locationId: storeB });
    const manager = t.actorOf(v, { role: "manager" });
    for (const [actor, productId] of [
      [newOwner(t, v), theirs],
      [newOwner(t, v), uuidv7()],
      [manager, atB],
    ] as const) {
      await expect(t.h.getVendorProduct({ actor, productId }, meta())).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
    }
    const trade = t.addVendor({ kind: "service" });
    const { serviceId } = (await t.h.upsertService(
      {
        actor: newOwner(t, trade),
        category: "plumbing",
        name: "Leak repair",
        pricingType: "quote",
        calloutFeeCents: 0,
        idempotencyKey: key(),
      },
      meta(),
    )) as { serviceId: string };
    await expect(
      t.h.getVendorService({ actor: newOwner(t, v), serviceId }, meta()),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("staff, and a store not approved, are refused (FORBIDDEN)", async () => {
    const t = setup();
    const v = t.addVendor();
    const productId = await listProduct(t, v);
    for (const actor of [
      t.actorOf(v, { role: "staff" }),
      t.actorOf(v, { vendorStatus: "paused" }),
    ]) {
      await expect(t.h.getVendorProduct({ actor, productId }, meta())).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      await expect(
        t.h.getVendorService({ actor, serviceId: uuidv7() }, meta()),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    }
  });

  it("a list row names the size, how it is sold and the first photo", async () => {
    const t = setup();
    const v = t.addVendor();
    await listProduct(t, v, { sizeLabel: "2 kg", unit: "bag" });
    t.memory.seed((s) => {
      must(s.products[0]).imageKeys = ["first.jpg", "second.jpg"];
    });
    await expect(t.h.listVendorProducts({ actor: newOwner(t, v) }, meta())).resolves.toMatchObject({
      items: [{ sizeLabel: "2 kg", unit: "bag", imageKey: "first.jpg" }],
    });
  });

  it("the list says each product's brand, and nothing for one that has none (D-252)", async () => {
    const t = setup();
    const v = t.addVendor();
    await listProduct(t, v, { name: "Yam" });
    t.advance(1000);
    await listProduct(t, v, { name: "Garri", brand: "Ola" });
    for (const actor of [newOwner(t, v), t.actorOf(v, { role: "staff" })]) {
      const { items } = (await t.h.listVendorProducts({ actor }, meta())) as {
        items: Record<string, unknown>[];
      };
      expect(items.map((i) => [i["name"], i["brand"], "brand" in i])).toEqual([
        ["Garri", "Ola", true],
        ["Yam", undefined, false],
      ]);
    }
  });
});

describe("setProductStock: in stock or sold out, for staff too (AUTH.md §7)", () => {
  const stock = (
    t: Setup,
    actor: ReturnType<Setup["actorOf"]>,
    productId: string,
    inStock: boolean,
  ) => t.h.setProductStock({ actor, productId, inStock, idempotencyKey: key() }, meta());

  it("a staff member marks it sold out: only the stock changes, and stock.changed goes out once", async () => {
    const t = setup();
    const v = t.addVendor();
    const productId = await listProduct(t, v, { brand: "Ola", stockQty: 4 });
    const before = must(t.memory.state.products[0]);
    const jobs = t.memory.state.jobs.length;
    t.advance(1000);
    const input = {
      actor: t.actorOf(v, { role: "staff" }),
      productId,
      inStock: false,
      idempotencyKey: key(),
    };
    await expect(t.h.setProductStock(input, meta())).resolves.toEqual({
      productId,
      inStock: false,
    });
    await expect(t.h.setProductStock(input, meta())).resolves.toEqual({
      productId,
      inStock: false,
    });
    expect(must(t.memory.state.products[0])).toEqual({
      ...before,
      inStock: false,
      updatedAt: new Date(t.now()),
    });
    expect(t.events("stock.changed").map((e) => e.data)).toEqual([
      { productId, vendorId: v.vendorId, inStock: false },
    ]);
    // The words did not change, so nothing is embedded again.
    expect(t.memory.state.jobs).toHaveLength(jobs);
    await expect(t.h.setProductStock({ ...input, inStock: true }, meta())).rejects.toMatchObject({
      code: "IDEMPOTENCY_KEY_REUSED",
    });
  });

  it("already so: nothing is written and nothing is announced", async () => {
    const t = setup();
    const v = t.addVendor();
    const productId = await listProduct(t, v);
    const before = must(t.memory.state.products[0]);
    t.advance(1000);
    await expect(stock(t, newOwner(t, v), productId, true)).resolves.toEqual({
      productId,
      inStock: true,
    });
    expect(must(t.memory.state.products[0])).toEqual(before);
    expect(t.events("stock.changed")).toHaveLength(0);
  });

  it("back in stock drops a count of 0, which would still refuse every order; other counts stay", async () => {
    const t = setup();
    const v = t.addVendor();
    const none = await listProduct(t, v, { inStock: false, stockQty: 0 });
    const some = await listProduct(t, v, { inStock: false, stockQty: 6 });
    const stuck = await listProduct(t, v, { inStock: true, stockQty: 0 });
    for (const id of [none, some, stuck]) await stock(t, newOwner(t, v), id, true);
    const qty = (id: string) => must(t.memory.state.products.find((p) => p.id === id)).stockQty;
    expect([qty(none), qty(some), qty(stuck)]).toEqual([undefined, 6, undefined]);
  });

  it("another store's product, or one outside a staff member's locations, is NOT_FOUND", async () => {
    const t = setup();
    const storeB = uuidv7();
    const v = t.addVendor({ otherLocationIds: [storeB] });
    const other = t.addVendor();
    const theirs = await listProduct(t, other);
    const atB = await listProduct(t, v, { locationId: storeB });
    await expect(stock(t, newOwner(t, v), theirs, false)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(stock(t, t.actorOf(v, { role: "staff" }), atB, false)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    expect(t.memory.state.products.map((p) => p.inStock)).toEqual([true, true]);
  });

  it("a store not approved is FORBIDDEN", async () => {
    const t = setup();
    const v = t.addVendor();
    const productId = await listProduct(t, v);
    await expect(
      stock(t, t.actorOf(v, { vendorStatus: "paused" }), productId, false),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});
