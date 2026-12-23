import { describe, expect, it } from "vitest";

import { uuidv7 } from "../src/lib/ids";
import { key, listProduct, meta, must, productInput, setup } from "./helpers";
import type { FakeVendor, Setup } from "./helpers";

/**
 * Product photos (D-209): what a vendor sends is re-encoded and only the new copies are kept, in
 * the private bucket, under a key this service makes; a listing can drop or reorder its photos and
 * never name one that is not its own.
 */

const JPEG = "/9j/4AAQSkZJRgABAQ==";
const PNG = "iVBORw0KGgoAAAANSUhEUg==";

interface Added {
  productId: string;
  imageKey: string;
  imageKeys: string[];
}

const photoOf = (
  t: Setup,
  v: FakeVendor,
  productId: string,
  over: Record<string, unknown> = {},
) => ({
  actor: t.actorOf(v, { locationIds: [] }),
  productId,
  contentType: "image/jpeg",
  contentBase64: JPEG,
  idempotencyKey: key(),
  ...over,
});
const add = async (t: Setup, v: FakeVendor, productId: string, over = {}) =>
  (await t.h.uploadProductImage(photoOf(t, v, productId, over), meta())) as Added;
const text = (bytes: Uint8Array | undefined) => new TextDecoder().decode(bytes?.subarray(3));
const filesOf = (t: Setup) => [...t.photos.files.keys()].sort();
const both = (imageKey: string) => [imageKey, imageKey.replace(/\.jpg$/, ".small.jpg")].sort();

describe("uploadProductImage", () => {
  it("keeps a large and a small new copy, never the bytes sent, under a key it makes", async () => {
    const t = setup();
    const v = t.addVendor();
    const productId = await listProduct(t, v);
    t.advance(1000);
    const out = await add(t, v, productId);
    const folder = `vendors/${v.vendorId}/products/${productId}/`;
    expect(out.imageKey.startsWith(folder)).toBe(true);
    expect(out.imageKey.slice(folder.length)).toMatch(/^[0-9a-f-]{36}\.jpg$/);
    expect(out).toEqual({ productId, imageKey: out.imageKey, imageKeys: [out.imageKey] });
    expect(filesOf(t)).toEqual(both(out.imageKey));
    expect(text(t.photos.files.get(out.imageKey))).toBe("large:13");
    expect(text(t.photos.files.get(must(both(out.imageKey)[1])))).toBe("small:13");
    expect(must(t.memory.state.products[0])).toMatchObject({
      imageKeys: [out.imageKey],
      updatedAt: new Date(t.now()),
    });
    // A second one goes after the first.
    const second = await add(t, v, productId, { contentType: "image/png", contentBase64: PNG });
    expect(second.imageKeys).toEqual([out.imageKey, second.imageKey]);
  });

  it("a retry answers the first answer and stores nothing more; the key with another photo is refused", async () => {
    const t = setup();
    const v = t.addVendor();
    const productId = await listProduct(t, v);
    const input = photoOf(t, v, productId);
    const first = await t.h.uploadProductImage(input, meta());
    await expect(t.h.uploadProductImage(input, meta())).resolves.toEqual(first);
    expect(t.pictures.calls).toBe(1);
    expect(t.photos.files.size).toBe(2);
    await expect(
      t.h.uploadProductImage({ ...input, contentType: "image/png", contentBase64: PNG }, meta()),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });
    expect(t.photos.files.size).toBe(2);
    expect(must(t.memory.state.products[0]).imageKeys).toHaveLength(1);
  });

  it("the same send twice at once adds one photo and leaves no spare file", async () => {
    const t = setup();
    const v = t.addVendor();
    const productId = await listProduct(t, v);
    const input = photoOf(t, v, productId);
    let won: unknown;
    t.pictures.during = async () => {
      t.pictures.during = undefined;
      won = await t.h.uploadProductImage(input, meta());
    };
    const out = (await t.h.uploadProductImage(input, meta())) as Added;
    expect(out).toEqual(won);
    expect(t.pictures.calls).toBe(2);
    expect(must(t.memory.state.products[0]).imageKeys).toEqual([out.imageKey]);
    expect(filesOf(t)).toEqual(both(out.imageKey));
  });

  it("a retry once the photo was taken off the listing says so: the photos the product has now", async () => {
    const t = setup();
    const v = t.addVendor();
    const productId = await listProduct(t, v);
    const kept = await add(t, v, productId);
    const input = photoOf(t, v, productId);
    // The answer is lost; the form, which never learned of the photo, is saved without it.
    const lost = (await t.h.uploadProductImage(input, meta())) as Added;
    await t.h.upsertProduct(
      {
        actor: t.actorOf(v),
        ...productInput(v, { productId, imageKeys: [kept.imageKey] }),
        idempotencyKey: key(),
      },
      meta(),
    );
    await expect(t.h.uploadProductImage(input, meta())).resolves.toEqual({
      productId,
      imageKey: lost.imageKey,
      imageKeys: [kept.imageKey],
    });
    expect(filesOf(t)).toEqual(both(kept.imageKey));
    expect(t.pictures.calls).toBe(2);
  });

  it("200 photos a store in 24 hours, then RATE_LIMITED before the picture service is asked", async () => {
    const t = setup();
    const v = t.addVendor();
    const productId = await listProduct(t, v);
    const input = photoOf(t, v, productId);
    const first = await t.h.uploadProductImage(input, meta());
    t.memory.seed((s) => {
      const made = must([...s.keyed].find(([k]) => k.startsWith("uploadProductImage:")))[1];
      for (let n = 0; n < 199; n += 1) s.keyed.set(`uploadProductImage:seed-${String(n)}`, made);
    });
    await expect(add(t, v, productId)).rejects.toMatchObject({ code: "RATE_LIMITED" });
    expect(t.pictures.calls).toBe(1);
    expect(t.photos.files.size).toBe(2);
    // A retry of one already made is still answered, and another store is not held back.
    await expect(t.h.uploadProductImage(input, meta())).resolves.toEqual(first);
    const other = t.addVendor();
    await add(t, other, await listProduct(t, other));
    // A day later the store may add again.
    t.advance(24 * 60 * 60 * 1000 + 1);
    await expect(add(t, v, productId)).resolves.toMatchObject({ productId });
  });

  it("an eleventh photo is a CONFLICT, before the picture service is asked (it charges per photo)", async () => {
    const t = setup();
    const v = t.addVendor();
    const productId = await listProduct(t, v);
    t.memory.seed((s) => {
      must(s.products[0]).imageKeys = Array.from({ length: 10 }, (_, n) => `${String(n)}.jpg`);
    });
    await expect(add(t, v, productId)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(t.pictures.calls).toBe(0);
    expect(t.photos.files.size).toBe(0);
  });

  it("filled up meanwhile: a CONFLICT, and what was stored for it is removed", async () => {
    const t = setup();
    const v = t.addVendor();
    const productId = await listProduct(t, v);
    t.pictures.during = () => {
      t.memory.seed((s) => {
        must(s.products[0]).imageKeys = Array.from({ length: 10 }, (_, n) => `${String(n)}.jpg`);
      });
    };
    await expect(add(t, v, productId)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(t.photos.files.size).toBe(0);
  });

  it("a file that starts like a photo but cannot be read as one is VALIDATION_FAILED, nothing kept", async () => {
    const t = setup();
    const v = t.addVendor();
    const productId = await listProduct(t, v);
    t.pictures.unreadable = true;
    await expect(add(t, v, productId)).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    expect(t.photos.files.size).toBe(0);
    expect(must(t.memory.state.products[0]).imageKeys).toEqual([]);
  });

  it("the picture service failing is UNAVAILABLE: its code is logged, nothing of the photo", async () => {
    const t = setup();
    const v = t.addVendor();
    const productId = await listProduct(t, v);
    t.pictures.fail = Object.assign(new Error("limit reached for account 123"), { code: 9422 });
    await expect(add(t, v, productId)).rejects.toMatchObject({ code: "UNAVAILABLE" });
    const log = t.lines.join("\n");
    expect(log).toContain("9422");
    expect(log).not.toMatch(/account 123|4AAQ|vendors\//);
    expect(t.photos.files.size).toBe(0);
  });

  it("the bucket failing half way is UNAVAILABLE, and the half is removed", async () => {
    const t = setup();
    const v = t.addVendor();
    const productId = await listProduct(t, v);
    const put = t.photos.put.bind(t.photos);
    t.photos.put = (k, bytes) =>
      k.endsWith(".small.jpg") ? Promise.reject(new Error("bucket down")) : put(k, bytes);
    await expect(add(t, v, productId)).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(t.photos.files.size).toBe(0);
    expect(must(t.memory.state.products[0]).imageKeys).toEqual([]);
  });

  it("staff are FORBIDDEN; another store's product, or one outside a manager's locations, NOT_FOUND", async () => {
    const t = setup();
    const storeB = uuidv7();
    const v = t.addVendor({ otherLocationIds: [storeB] });
    const other = t.addVendor();
    const theirs = await listProduct(t, other);
    const atB = await listProduct(t, v, { locationId: storeB });
    const mine = await listProduct(t, v);
    for (const [productId, actor, code] of [
      [mine, t.actorOf(v, { role: "staff" }), "FORBIDDEN"],
      [mine, t.actorOf(v, { vendorStatus: "paused" }), "FORBIDDEN"],
      [theirs, t.actorOf(v), "NOT_FOUND"],
      [uuidv7(), t.actorOf(v), "NOT_FOUND"],
      [atB, t.actorOf(v, { role: "manager" }), "NOT_FOUND"],
    ] as const) {
      await expect(add(t, v, productId, { actor })).rejects.toMatchObject({ code });
    }
    expect(t.pictures.calls).toBe(0);
    expect(t.photos.files.size).toBe(0);
  });
});

describe("a listing's photos on upsertProduct", () => {
  const save = (
    t: Setup,
    v: FakeVendor,
    productId: string | undefined,
    over: Record<string, unknown>,
  ) =>
    t.h.upsertProduct(
      {
        actor: t.actorOf(v),
        ...(productId === undefined ? {} : { productId }),
        ...productInput(v, over),
        idempotencyKey: key(),
      },
      meta(),
    );

  it("reorders them, and drops the ones left out with their files", async () => {
    const t = setup();
    const v = t.addVendor();
    const productId = await listProduct(t, v);
    const a = (await add(t, v, productId)).imageKey;
    const b = (await add(t, v, productId)).imageKey;
    await save(t, v, productId, { imageKeys: [b, a] });
    expect(must(t.memory.state.products[0]).imageKeys).toEqual([b, a]);
    expect(t.photos.files.size).toBe(4);
    await save(t, v, productId, { imageKeys: [b] });
    expect(must(t.memory.state.products[0]).imageKeys).toEqual([b]);
    expect(filesOf(t)).toEqual(both(b));
    // Left out altogether: kept.
    await save(t, v, productId, { priceCents: 950 });
    expect(must(t.memory.state.products[0]).imageKeys).toEqual([b]);
    expect(filesOf(t)).toEqual(both(b));
  });

  it("never takes a key that is not this product's own photo: VALIDATION_FAILED", async () => {
    const t = setup();
    const v = t.addVendor();
    const other = t.addVendor();
    const productId = await listProduct(t, v);
    const second = await listProduct(t, v);
    const theirs = await listProduct(t, other);
    const mine = (await add(t, v, productId)).imageKey;
    const sibling = (await add(t, v, second)).imageKey;
    const foreign = (await add(t, other, theirs)).imageKey;
    for (const imageKeys of [
      [sibling],
      [foreign],
      [mine, foreign],
      ["made/up.jpg"],
      [mine, mine],
    ]) {
      await expect(save(t, v, productId, { imageKeys })).rejects.toMatchObject({
        code: "VALIDATION_FAILED",
      });
    }
    // A new product has no photo yet, so it can name none.
    await expect(save(t, v, undefined, { imageKeys: [mine] })).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
    });
    await expect(save(t, v, undefined, { imageKeys: [] })).resolves.toMatchObject({
      created: true,
    });
    expect(t.photos.files.size).toBe(6);
  });

  it("a refused save removes no file, and a file that cannot be removed does not fail the save", async () => {
    const t = setup();
    const v = t.addVendor();
    const productId = await listProduct(t, v);
    const imageKey = (await add(t, v, productId)).imageKey;
    await expect(
      save(t, v, productId, { imageKeys: [], salePriceCents: 5000 }),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    expect(filesOf(t)).toEqual(both(imageKey));
    t.photos.failOn = /./;
    await expect(save(t, v, productId, { imageKeys: [] })).resolves.toMatchObject({
      created: false,
    });
    expect(must(t.memory.state.products[0]).imageKeys).toEqual([]);
    expect(t.lines.join("\n")).toContain("photo_files_left");
  });
});

describe("getProductImages", () => {
  it("answers the small copies to staff, leaving out what is not theirs to see", async () => {
    const t = setup();
    const storeB = uuidv7();
    const v = t.addVendor({ otherLocationIds: [storeB] });
    const other = t.addVendor();
    const mine = await listProduct(t, v);
    const atB = await listProduct(t, v, { locationId: storeB });
    const theirs = await listProduct(t, other);
    const [a, b, c] = [
      (await add(t, v, mine)).imageKey,
      (await add(t, v, atB)).imageKey,
      (await add(t, other, theirs)).imageKey,
    ];
    const gone = (await add(t, v, mine)).imageKey;
    for (const k of both(gone)) t.photos.files.delete(k);
    const images = [
      { productId: mine, imageKey: a },
      { productId: mine, imageKey: a },
      { productId: atB, imageKey: b },
      { productId: theirs, imageKey: c },
      // Another store's photo under this store's product.
      { productId: mine, imageKey: c },
      { productId: mine, imageKey: gone },
      { productId: uuidv7(), imageKey: a },
    ];
    const out = (await t.h.getProductImages(
      { actor: t.actorOf(v, { role: "staff" }), images },
      meta(),
    )) as { items: { imageKey: string; contentType: string; contentBase64: string }[] };
    expect(out.items.map((i) => i.imageKey)).toEqual([a]);
    expect(must(out.items[0]).contentType).toBe("image/jpeg");
    expect(atob(must(out.items[0]).contentBase64)).toContain("small:13");
    const owner = (await t.h.getProductImages(
      { actor: t.actorOf(v, { locationIds: [] }), images },
      meta(),
    )) as typeof out;
    expect(owner.items.map((i) => i.imageKey)).toEqual([a, b]);
  });

  it("never reads a file outside the product's own folder, whatever an old listing names", async () => {
    const t = setup();
    const v = t.addVendor();
    const productId = await listProduct(t, v);
    const imageKey = "vendors/another/secret.png";
    t.photos.files.set(imageKey, Uint8Array.from([1]));
    t.memory.seed((s) => {
      must(s.products[0]).imageKeys = [imageKey];
    });
    await expect(
      t.h.getProductImages({ actor: t.actorOf(v), images: [{ productId, imageKey }] }, meta()),
    ).resolves.toEqual({ items: [] });
  });

  it("a store not approved is FORBIDDEN", async () => {
    const t = setup();
    const v = t.addVendor();
    await expect(
      t.h.getProductImages(
        {
          actor: t.actorOf(v, { vendorStatus: "paused" }),
          images: [{ productId: uuidv7(), imageKey: "a.jpg" }],
        },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});
