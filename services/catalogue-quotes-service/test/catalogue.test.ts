import { describe, expect, it } from "vitest";

import { uuidv7 } from "../src/lib/ids";
import { DAY, HOUR, key, listProduct, meta, must, productInput, setup } from "./helpers";

describe("upsertProduct", () => {
  it("creates a listing, queues its embedding, and a retry with the key changes nothing", async () => {
    const t = setup();
    const v = t.addVendor();
    const input = { actor: t.actorOf(v), ...productInput(v), idempotencyKey: key() };
    const first = (await t.h.upsertProduct(input, meta())) as {
      productId: string;
      created: boolean;
    };
    expect(first.created).toBe(true);
    await expect(t.h.upsertProduct(input, meta())).resolves.toEqual(first);
    expect(t.memory.state.products).toHaveLength(1);
    expect(t.memory.state.jobs).toHaveLength(1);
    await expect(t.h.upsertProduct({ ...input, priceCents: 999 }, meta())).rejects.toMatchObject({
      code: "IDEMPOTENCY_KEY_REUSED",
    });
  });

  it("updates the vendor's own listing; stock.changed only when stock changes", async () => {
    const t = setup();
    const v = t.addVendor();
    const productId = await listProduct(t, v);
    const update = (over: Record<string, unknown>) =>
      t.h.upsertProduct(
        { actor: t.actorOf(v), productId, ...productInput(v, over), idempotencyKey: key() },
        meta(),
      );
    await expect(update({ priceCents: 950 })).resolves.toEqual({ productId, created: false });
    expect(t.events("stock.changed")).toHaveLength(0);
    await update({ priceCents: 950, inStock: false });
    expect(t.events("stock.changed").map((e) => e.data)).toEqual([
      { productId, vendorId: v.vendorId, inStock: false },
    ]);
    expect(must(t.memory.state.products[0]).priceCents).toBe(950);
  });

  it("another vendor's product is NOT_FOUND, and stays as it was", async () => {
    const t = setup();
    const a = t.addVendor();
    const b = t.addVendor();
    const productId = await listProduct(t, a);
    await expect(
      t.h.upsertProduct(
        { actor: t.actorOf(b), productId, ...productInput(b), idempotencyKey: key() },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(must(t.memory.state.products[0]).vendorId).toBe(a.vendorId);
  });

  it("refuses a location outside the actor's, a sale not below the price, a bad window", async () => {
    const t = setup();
    const v = t.addVendor();
    const write = (over: Record<string, unknown>) =>
      t.h.upsertProduct(
        { actor: t.actorOf(v), ...productInput(v, over), idempotencyKey: key() },
        meta(),
      );
    await expect(write({ locationId: uuidv7() })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(write({ salePriceCents: 899 })).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
    });
    await expect(
      write({
        salePriceCents: 500,
        saleStartsAt: new Date(Date.now() + DAY).toISOString(),
        saleEndsAt: new Date(Date.now() + HOUR).toISOString(),
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    expect(t.memory.state.products).toHaveLength(0);
  });

  it("staff, and a vendor not approved, cannot write (FORBIDDEN), recording nothing", async () => {
    const t = setup();
    const v = t.addVendor();
    for (const actor of [
      t.actorOf(v, { role: "staff" }),
      t.actorOf(v, { vendorStatus: "paused" }),
      t.actorOf(v, { vendorStatus: "under_review" }),
    ]) {
      await expect(
        t.h.upsertProduct({ actor, ...productInput(v), idempotencyKey: key() }, meta()),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    }
    expect(t.memory.state.products).toHaveLength(0);
    expect(t.memory.state.keyed.size).toBe(0);
  });

  it("a manager scoped to one store cannot edit or move another store's product (NOT_FOUND)", async () => {
    const t = setup();
    const v = t.addVendor();
    const storeB = uuidv7();
    v.otherLocationIds = [storeB];
    const owner = t.actorOf(v, { locationIds: [v.locationId, storeB] });
    const { productId } = (await t.h.upsertProduct(
      {
        actor: owner,
        ...productInput(v, { locationId: storeB, name: "B's" }),
        idempotencyKey: key(),
      },
      meta(),
    )) as { productId: string };
    // The owner listed it at store B; the manager only has store A (v.locationId).
    const manager = t.actorOf(v, { role: "manager", locationIds: [v.locationId] });
    await expect(
      t.h.upsertProduct(
        { actor: manager, productId, ...productInput(v, { name: "moved" }), idempotencyKey: key() },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(must(t.memory.state.products[0])).toMatchObject({ locationId: storeB, name: "B's" });
  });

  it("a full update replaces the listing's fields, but images it does not send are kept", async () => {
    const t = setup();
    const v = t.addVendor();
    const productId = await listProduct(t, v, { brand: "Ola" });
    t.memory.seed((s) => {
      must(s.products[0]).imageKeys = ["vendor/x/1.jpg"];
    });
    await t.h.upsertProduct(
      {
        actor: t.actorOf(v),
        productId,
        ...productInput(v, { priceCents: 950 }),
        idempotencyKey: key(),
      },
      meta(),
    );
    expect(must(t.memory.state.products[0])).toMatchObject({
      priceCents: 950,
      imageKeys: ["vendor/x/1.jpg"],
    });
    expect(must(t.memory.state.products[0]).brand).toBeUndefined();
  });
});

describe("upsertService", () => {
  it("creates a trade's service and checks its pricing fields", async () => {
    const t = setup();
    const v = t.addVendor({ kind: "service" });
    const base = {
      actor: t.actorOf(v),
      category: "plumbing",
      name: "Emergency leak repair",
      pricingType: "hourly" as const,
      hourlyRateCents: 9500,
      calloutFeeCents: 7500,
    };
    const out = (await t.h.upsertService({ ...base, idempotencyKey: key() }, meta())) as {
      created: boolean;
    };
    expect(out.created).toBe(true);
    await expect(
      t.h.upsertService({ ...base, hourlyRateCents: undefined, idempotencyKey: key() }, meta()),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    expect(t.memory.state.services).toHaveLength(1);
    expect(t.memory.state.jobs.map((j) => j.entity)).toEqual(["service"]);
  });
});

describe("getProducts (live price and stock for draft re-checks)", () => {
  it("answers the current price with a running sale, and leaves unknown ids out", async () => {
    const t = setup();
    const v = t.addVendor();
    const productId = await listProduct(t, v, {
      salePriceCents: 699,
      saleStartsAt: new Date(t.now() - HOUR).toISOString(),
      saleEndsAt: new Date(t.now() + HOUR).toISOString(),
      stockQty: 12,
    });
    const out = (await t.h.getProducts({ ids: [productId, uuidv7()] }, meta())) as {
      items: { productId: string; priceCents: number; active: boolean; stockQty?: number }[];
    };
    expect(out.items).toEqual([
      {
        productId,
        vendorId: v.vendorId,
        locationId: v.locationId,
        name: "Garri (white)",
        priceCents: 699,
        taxCategory: "basic_grocery",
        inStock: true,
        stockQty: 12,
        active: true,
      },
    ]);
    t.advance(2 * HOUR);
    const later = (await t.h.getProducts({ ids: [productId] }, meta())) as typeof out;
    expect(must(later.items[0]).priceCents).toBe(899);
  });

  it("a product of a vendor no longer approved is reported inactive", async () => {
    const t = setup();
    const v = t.addVendor();
    const productId = await listProduct(t, v);
    t.memory.seed((s) =>
      s.vendors.set(v.vendorId, { kind: "product", status: "paused", at: t.now() }),
    );
    const out = (await t.h.getProducts({ ids: [productId] }, meta())) as {
      items: { active: boolean }[];
    };
    expect(must(out.items[0]).active).toBe(false);
  });
});

describe("listVendorProducts / listVendorServices (D-028)", () => {
  it("pages newest first, filters by status and location, the vendor from the actor only", async () => {
    const t = setup();
    const v = t.addVendor();
    const other = t.addVendor();
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      ids.push(await listProduct(t, v, { name: `Item ${i}`, inStock: i !== 1 }));
      t.advance(1000);
    }
    await listProduct(t, other);
    const first = (await t.h.listVendorProducts(
      { actor: t.actorOf(v, { role: "staff" }), page: { limit: 2 } },
      meta(),
    )) as { items: { productId: string }[]; nextCursor?: string };
    expect(first.items.map((i) => i.productId)).toEqual([ids[2], ids[1]]);
    const second = (await t.h.listVendorProducts(
      { actor: t.actorOf(v), page: { limit: 2, cursor: must(first.nextCursor) } },
      meta(),
    )) as typeof first;
    expect(second.items.map((i) => i.productId)).toEqual([ids[0]]);
    expect(second.nextCursor).toBeUndefined();
    const out = (await t.h.listVendorProducts(
      { actor: t.actorOf(v), status: ["out_of_stock"] },
      meta(),
    )) as typeof first;
    expect(out.items.map((i) => i.productId)).toEqual([ids[1]]);
  });

  it("shows only the products of the actor's own locations", async () => {
    const t = setup();
    const v = t.addVendor();
    const storeB = uuidv7();
    v.otherLocationIds = [storeB];
    const mine = await listProduct(t, v);
    await t.h.upsertProduct(
      {
        actor: t.actorOf(v, { locationIds: [v.locationId, storeB] }),
        ...productInput(v, { locationId: storeB }),
        idempotencyKey: key(),
      },
      meta(),
    );
    const staff = t.actorOf(v, { role: "staff", locationIds: [v.locationId] });
    const out = (await t.h.listVendorProducts({ actor: staff }, meta())) as {
      items: { productId: string }[];
    };
    expect(out.items.map((i) => i.productId)).toEqual([mine]);
    const asked = (await t.h.listVendorProducts(
      { actor: staff, locationId: storeB },
      meta(),
    )) as typeof out;
    expect(asked.items).toEqual([]);
  });

  it("a forged cursor is VALIDATION_FAILED; a vendor not approved is FORBIDDEN", async () => {
    const t = setup();
    const v = t.addVendor();
    await expect(
      t.h.listVendorProducts({ actor: t.actorOf(v), page: { cursor: "nope" } }, meta()),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    await expect(
      t.h.listVendorServices({ actor: t.actorOf(v, { vendorStatus: "applied" }) }, meta()),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});
