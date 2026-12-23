import { describe, expect, it } from "vitest";

import { type Product, type ProductForm, productForm, serviceForm } from "../src/lib/catalogue";
import { type PhotoToSend, productSaver, serviceSaver } from "../src/lib/catalogue-save";
import type { Answer } from "../src/lib/client";

const ID = "0190c5a0-0000-7000-8000-000000000001";
const AT = "0190c5a0-0000-7000-8000-0000000000a1";
const category = "groceries";

const HELD: Product = {
  productId: ID,
  locationId: AT,
  name: "Puna yam",
  category,
  unit: "each",
  priceCents: 1899,
  taxCategory: "grocery",
  inStock: true,
  imageKeys: ["k1", "k2"],
  active: true,
};
const NEW: ProductForm = {
  ...productForm(undefined, { lang: "en", locationId: AT, tax: "grocery" }),
  name: "Puna yam",
  price: "18.99",
};
const photo = (id: string): PhotoToSend => ({ id, url: `data:image/jpeg;base64,/9j/${id}` });

const ok = (body: unknown): Answer => ({ ok: true, status: 200, body });
const no = (status: number, code: string): Answer => ({ ok: false, status, code });
/** The connection dropped: the request may have landed. */
const LOST = no(0, "UNAVAILABLE");

/** Answers its writes in order, and what was sent; a read answers what the store holds `now`. */
function backend(...answers: Answer[]) {
  const calls: { method: string; body: Record<string, unknown> }[] = [];
  let n = 0;
  return {
    calls,
    now: ok(HELD),
    post(path: string, body: unknown): Promise<Answer> {
      const method = path.slice(path.lastIndexOf("/") + 1);
      if (method === "getVendorProduct") return Promise.resolve(this.now);
      calls.push({ method, body: body as Record<string, unknown> });
      return Promise.resolve(answers[calls.length - 1] ?? no(503, "UNAVAILABLE"));
    },
    newKey: () => `key-${String(++n)}`,
  };
}

describe("productSaver: the listing, then its photos", () => {
  it("adds a product, then sends each photo to it with the photo's own key", async () => {
    const b = backend(
      ok({ productId: ID, created: true }),
      ok({ productId: ID, imageKey: "a", imageKeys: ["a"] }),
      ok({ productId: ID, imageKey: "b", imageKeys: ["a", "b"] }),
    );
    const seen: string[] = [];
    const saver = productSaver(b, { held: undefined, form: NEW, category });
    const done = await saver.save(NEW, {
      photos: [photo("p1"), photo("p2")],
      onPhoto: (n, total) => seen.push(`${String(n)}/${String(total)}`),
    });
    expect(done).toMatchObject({ kind: "saved", created: true });
    expect(done.kind === "saved" && done.held.imageKeys).toEqual(["a", "b"]);
    expect(done.kind === "saved" && done.held.productId).toBe(ID);
    expect(seen).toEqual(["1/2", "2/2"]);
    expect(b.calls.map((c) => c.method)).toEqual([
      "upsertProduct",
      "uploadProductImage",
      "uploadProductImage",
    ]);
    expect(b.calls[1]?.body).toEqual({
      productId: ID,
      contentType: "image/jpeg",
      contentBase64: "/9j/p1",
      idempotencyKey: "p1",
    });
  });

  it("sends the same request again after an answer was lost: one product, not two", async () => {
    const b = backend(LOST, ok({ productId: ID, created: true }));
    const saver = productSaver(b, { held: undefined, form: NEW, category });
    expect(await saver.save(NEW, {})).toEqual({
      kind: "refused",
      code: "UNAVAILABLE",
      unsure: true,
    });
    expect((await saver.save(NEW, {})).kind).toBe("saved");
    expect(b.calls[1]).toEqual(b.calls[0]);
  });

  it("a field changed after a lost answer still makes one product: the first request again, then an edit", async () => {
    const b = backend(LOST, ok({ productId: ID, created: true }), ok({ productId: ID }));
    const saver = productSaver(b, { held: undefined, form: NEW, category });
    await saver.save(NEW, {});
    const done = await saver.save({ ...NEW, price: "20" }, {});
    expect(done).toMatchObject({ kind: "saved", created: true });
    expect(b.calls[1]).toEqual(b.calls[0]);
    expect(b.calls[2]?.body).toMatchObject({ productId: ID, priceCents: 2000 });
    expect(b.calls[2]?.body["idempotencyKey"]).not.toBe(b.calls[0]?.body["idempotencyKey"]);
  });

  it("when the lost one never landed and is refused now, the changed one is added", async () => {
    const b = backend(LOST, no(422, "RESTRICTED_ITEM"), ok({ productId: ID, created: true }));
    const saver = productSaver(b, { held: undefined, form: NEW, category });
    await saver.save(NEW, {});
    const done = await saver.save({ ...NEW, name: "Yam" }, {});
    expect(done.kind).toBe("saved");
    expect(b.calls[2]?.body).toMatchObject({ name: "Yam" });
    expect(b.calls[2]?.body).not.toHaveProperty("productId");
  });

  it.each([
    [429, "RATE_LIMITED"],
    [403, "FORBIDDEN"],
    [409, "IDEMPOTENCY_KEY_REUSED"],
    [401, "SESSION_INVALID"],
  ])(
    "a %i on the second try says nothing about the first: it is still asked about (%s)",
    async (status, code) => {
      const b = backend(LOST, no(status, code), ok({ productId: ID, created: true }), ok({}));
      const saver = productSaver(b, { held: undefined, form: NEW, category });
      await saver.save(NEW, {});
      // Changed meanwhile: the new one must not go out while the first may be there.
      const changed = { ...NEW, name: "Yam" };
      expect((await saver.save(changed, {})).kind).toBe(status === 401 ? "ended" : "refused");
      expect(b.calls).toHaveLength(2);
      await saver.save(changed, {});
      expect(b.calls[1]).toEqual(b.calls[0]);
      expect(b.calls[2]).toEqual(b.calls[0]);
      expect(b.calls[3]?.body).toMatchObject({ productId: ID, name: "Yam" });
    },
  );

  it("a refusal is final: the next try is a new request", async () => {
    const b = backend(no(400, "VALIDATION_FAILED"), ok({ productId: ID, created: true }));
    const saver = productSaver(b, { held: undefined, form: NEW, category });
    expect(await saver.save(NEW, {})).toEqual({
      kind: "refused",
      code: "VALIDATION_FAILED",
      unsure: false,
    });
    await saver.save(NEW, {});
    expect(b.calls[1]?.body["idempotencyKey"]).not.toBe(b.calls[0]?.body["idempotencyKey"]);
  });

  it("the session over ends it, at the listing or at a photo", async () => {
    const over = no(401, "SESSION_INVALID");
    const first = productSaver(backend(over), { held: undefined, form: NEW, category });
    expect(await first.save(NEW, {})).toEqual({ kind: "ended" });
    const b = backend(ok({ productId: ID, created: true }), over);
    const second = productSaver(b, { held: undefined, form: NEW, category });
    expect(await second.save(NEW, { photos: [photo("p1")] })).toEqual({ kind: "ended" });
  });

  it("an answer it cannot read is not a save", async () => {
    const saver = productSaver(backend(ok({})), { held: undefined, form: NEW, category });
    expect(await saver.save(NEW, {})).toMatchObject({ kind: "refused", unsure: true });
  });

  it("a photo that fails leaves the product saved, and only that photo to send again", async () => {
    const b = backend(
      ok({ productId: ID, created: true }),
      ok({ productId: ID, imageKey: "a", imageKeys: ["a"] }),
      LOST,
      ok({ productId: ID, imageKey: "b", imageKeys: ["a", "b"] }),
    );
    const saver = productSaver(b, { held: undefined, form: NEW, category });
    const photos = [photo("p1"), photo("p2"), photo("p3")];
    const half = await saver.save(NEW, { photos });
    expect(half).toMatchObject({
      kind: "photos",
      code: "UNAVAILABLE",
      sent: ["p1"],
      unusable: [],
    });
    expect(half.kind === "photos" && half.held).toMatchObject({ productId: ID, imageKeys: ["a"] });
    // Nothing else changed: the listing is not sent again, and the photo keeps its key.
    const done = await saver.save(NEW, { photos: [photo("p2")] });
    expect(done).toMatchObject({ kind: "saved", created: true });
    expect(b.calls.map((c) => c.method)).toEqual([
      "upsertProduct",
      "uploadProductImage",
      "uploadProductImage",
      "uploadProductImage",
    ]);
    expect(b.calls[3]?.body["idempotencyKey"]).toBe("p2");
  });

  it("a picture the service cannot read does not hold back the ones after it", async () => {
    const b = backend(
      no(400, "VALIDATION_FAILED"),
      ok({ productId: ID, imageKey: "k3", imageKeys: ["k1", "k2", "k3"] }),
    );
    const form = productForm(HELD, { lang: "en", locationId: AT, tax: "" });
    const saver = productSaver(b, { held: HELD, form, category });
    expect(await saver.save(form, { photos: [photo("bad"), photo("good")] })).toMatchObject({
      kind: "photos",
      code: "VALIDATION_FAILED",
      sent: ["good"],
      unusable: ["bad"],
    });
  });

  it("the stock is the store's as it is now, unless the person changed it here", async () => {
    const form = productForm(HELD, { lang: "en", locationId: AT, tax: "" });
    // Sold out from a phone while the form was open for its name.
    const b = backend(ok({ productId: ID }), ok({ productId: ID }));
    b.now = ok({ ...HELD, inStock: false, stockQty: 4 });
    const saver = productSaver(b, { held: HELD, form, category });
    const named = { ...form, name: "Yam" };
    const done = await saver.save(named, { keep: HELD.imageKeys });
    expect(b.calls[0]?.body).toMatchObject({ name: "Yam", inStock: false, stockQty: 4 });
    expect(done.kind === "saved" && done.held).toMatchObject({ inStock: false, stockQty: 4 });
    // Put back in stock here: that is what they asked for.
    const second = productSaver(b, {
      held: { ...HELD, inStock: false },
      form: { ...form, state: "out" },
      category,
    });
    await second.save({ ...form, state: "in" }, {});
    expect(b.calls[1]?.body).toMatchObject({ inStock: true });
  });

  it("hidden from another screen meanwhile, it stays hidden", async () => {
    const form = productForm(HELD, { lang: "en", locationId: AT, tax: "" });
    const b = backend(ok({ productId: ID }));
    b.now = ok({ ...HELD, active: false });
    await productSaver(b, { held: HELD, form, category }).save({ ...form, price: "20" }, {});
    expect(b.calls[0]?.body).toMatchObject({ priceCents: 2000, active: false, inStock: true });
  });

  it("sends nothing when the listing cannot be read first", async () => {
    const form = productForm(HELD, { lang: "en", locationId: AT, tax: "" });
    const b = backend(ok({ productId: ID }));
    const saver = productSaver(b, { held: HELD, form, category });
    const named = { ...form, name: "Yam" };
    b.now = LOST;
    const failed = { kind: "refused", code: "UNAVAILABLE", unsure: false };
    expect(await saver.save(named, {})).toEqual(failed);
    b.now = ok({ productId: ID });
    expect(await saver.save(named, {})).toEqual(failed);
    b.now = no(404, "NOT_FOUND");
    expect(await saver.save(named, {})).toEqual({ ...failed, code: "NOT_FOUND" });
    b.now = no(401, "SESSION_INVALID");
    expect(await saver.save(named, {})).toEqual({ kind: "ended" });
    expect(b.calls).toEqual([]);
    b.now = ok(HELD);
    expect((await saver.save(named, {})).kind).toBe("saved");
  });

  it("a photo taken off goes; one added elsewhere meanwhile stays", async () => {
    const form = productForm(HELD, { lang: "en", locationId: AT, tax: "" });
    const b = backend(ok({ productId: ID }));
    b.now = ok({ ...HELD, imageKeys: ["k1", "k2", "k3"] });
    const done = await productSaver(b, { held: HELD, form, category }).save(form, { keep: ["k2"] });
    expect(b.calls[0]?.body).toHaveProperty("imageKeys", ["k2", "k3"]);
    expect(done.kind === "saved" && done.held.imageKeys).toEqual(["k2", "k3"]);
  });

  it("an edit sends its fields back; photos only when one was taken off", async () => {
    const form = productForm(HELD, { lang: "en", locationId: AT, tax: "" });
    const b = backend(ok({ productId: ID }), ok({ productId: ID }));
    const saver = productSaver(b, { held: HELD, form, category });
    expect(saver.isChanged(form, HELD.imageKeys)).toBe(false);
    expect(saver.isChanged({ ...form, name: "Yam" }, HELD.imageKeys)).toBe(true);
    expect(saver.isChanged(form, ["k1"])).toBe(true);

    const named = { ...form, name: "Yam" };
    const done = await saver.save(named, { keep: HELD.imageKeys });
    expect(done).toMatchObject({ kind: "saved", created: false });
    expect(b.calls[0]?.body).toMatchObject({ productId: ID, name: "Yam", unit: "each" });
    expect(b.calls[0]?.body).not.toHaveProperty("imageKeys");
    // What was saved is what the next change is measured from.
    expect(saver.isChanged(named, HELD.imageKeys)).toBe(false);

    const fewer = await saver.save(named, { keep: ["k2"] });
    expect(b.calls[1]?.body).toHaveProperty("imageKeys", ["k2"]);
    expect(fewer.kind === "saved" && fewer.held.imageKeys).toEqual(["k2"]);
  });

  it("saves nothing when nothing changed", async () => {
    const form = productForm(HELD, { lang: "en", locationId: AT, tax: "" });
    const b = backend();
    const saver = productSaver(b, { held: HELD, form, category });
    expect(await saver.save(form, { keep: HELD.imageKeys })).toMatchObject({ kind: "saved" });
    expect(b.calls).toEqual([]);
  });
});

describe("serviceSaver", () => {
  it("adds and edits a service the same way, with no photos", async () => {
    const form = { ...serviceForm(undefined, "en"), name: "Haircut", price: "45" };
    const b = backend(LOST, ok({ serviceId: ID, created: true }), ok({ serviceId: ID }));
    const saver = serviceSaver(b, { held: undefined, form, category: "beauty" });
    await saver.save(form);
    const done = await saver.save(form);
    expect(done).toMatchObject({ kind: "saved", created: true });
    expect(done.kind === "saved" && done.held).toMatchObject({ serviceId: ID, priceCents: 4500 });
    expect(b.calls[1]).toEqual(b.calls[0]);
    await saver.save({ ...form, price: "50" });
    expect(b.calls[2]).toMatchObject({
      method: "upsertService",
      body: { serviceId: ID, priceCents: 5000 },
    });
  });
});
