import { describe, expect, it } from "vitest";

import { runMinute } from "../src/jobs";
import { uuidv7 } from "../src/lib/ids";
import { HOME, key, listProduct, meta, must, setup } from "./helpers";
import { fakeEmbedder } from "./helpers";

interface Hits {
  items: {
    productId: string;
    vendorId: string;
    vendorName: string;
    name: string;
    priceCents: number;
    distanceM: number;
    rating?: { avg: number; count: number };
    score: number;
  }[];
}

const search = (t: ReturnType<typeof setup>, query: string, limit = 10) =>
  t.h.searchProducts(
    { query, userPoint: HOME, fulfilment: "delivery", limit },
    meta(),
  ) as Promise<Hits>;

describe("searchProducts: filter, hybrid match, rank", () => {
  it("finds a listing by a synonym (gari → garri), nearest first among equals", async () => {
    const t = setup();
    t.memory.seed((s) => {
      s.synonyms.set("gari", ["garri"]);
      s.synonyms.set("garri", ["gari"]);
    });
    const far = t.addVendor({ distanceM: 4000, name: "Far Foods" });
    const near = t.addVendor({ distanceM: 800, name: "Near Mart" });
    const pFar = await listProduct(t, far, { name: "Garri (white)" });
    const pNear = await listProduct(t, near, { name: "Ijebu garri" });
    await listProduct(t, near, { name: "Basmati rice" });
    const out = await search(t, "gari");
    expect(out.items.map((i) => i.productId)).toEqual([pNear, pFar]);
    expect(must(out.items[0]).vendorName).toBe("Near Mart");
    expect(must(out.items[0]).distanceM).toBe(800);
  });

  it("a phrase synonym: yam flour finds elubo", async () => {
    const t = setup();
    t.memory.seed((s) => s.synonyms.set("yam flour", ["elubo"]));
    const v = t.addVendor();
    const id = await listProduct(t, v, { name: "Elubo 1kg" });
    expect((await search(t, "yam flour")).items.map((i) => i.productId)).toEqual([id]);
  });

  it("hides vendors not approved, inactive and out-of-stock listings, and stores out of range", async () => {
    const t = setup();
    const ok = t.addVendor();
    const paused = t.addVendor();
    const id = await listProduct(t, ok, { name: "Egusi seeds" });
    await listProduct(t, ok, { name: "Egusi ground", inStock: false });
    await listProduct(t, ok, { name: "Egusi old", active: false });
    await listProduct(t, paused, { name: "Egusi paused" });
    t.memory.seed((s) =>
      s.vendors.set(paused.vendorId, { kind: "product", status: "paused", at: t.now() }),
    );
    // A store the directory does not list (out of range, closed): never searched.
    const outside = t.addVendor();
    await listProduct(t, outside, { name: "Egusi far" });
    t.vendors.splice(t.vendors.indexOf(outside), 1);
    expect((await search(t, "egusi")).items.map((i) => i.productId)).toEqual([id]);
  });

  it("one hit per store (its best match), the price with the sale, the vendor's rating", async () => {
    const t = setup();
    const v = t.addVendor({ ratingAvg: 4.6, ratingCount: 30, name: "Mama's" });
    await listProduct(t, v, { name: "Plantain chips" });
    const best = await listProduct(t, v, {
      name: "Plantain plantain green",
      salePriceCents: 500,
      saleStartsAt: new Date(t.now() - 1000).toISOString(),
    });
    const out = await search(t, "green plantain");
    expect(out.items).toHaveLength(1);
    expect(out.items[0]).toMatchObject({
      productId: best,
      priceCents: 500,
      vendorName: "Mama's",
      rating: { avg: 4.6, count: 30 },
    });
    expect(must(out.items[0]).score).toBeGreaterThan(0);
  });

  it("ranks with the weights: a cheaper store can beat a nearer one only when price weighs more", async () => {
    const t = setup();
    const near = t.addVendor({ distanceM: 500 });
    const cheap = t.addVendor({ distanceM: 3000 });
    const pNear = await listProduct(t, near, { name: "Fufu flour", priceCents: 1500 });
    const pCheap = await listProduct(t, cheap, { name: "Fufu flour", priceCents: 600 });
    expect((await search(t, "fufu")).items.map((i) => i.productId)).toEqual([pNear, pCheap]);
    t.memory.seed((s) =>
      s.weights.set("groceries", {
        version: 2,
        weights: { proximity: 0.1, eta: 0, price: 0.9, rating: 0, reliability: 0, familiarity: 0 },
      }),
    );
    expect((await search(t, "fufu")).items.map((i) => i.productId)).toEqual([pCheap, pNear]);
  });

  it("answers at most `limit`, nothing for words that match nothing, NOT_SERVED with no store near", async () => {
    const t = setup();
    const a = t.addVendor({ distanceM: 100 });
    const b = t.addVendor({ distanceM: 200 });
    await listProduct(t, a, { name: "Suya spice" });
    await listProduct(t, b, { name: "Suya spice hot" });
    expect((await search(t, "suya", 1)).items).toHaveLength(1);
    expect((await search(t, "zzzz")).items).toEqual([]);
    expect((await search(t, "!!!")).items).toEqual([]);
    t.vendors.length = 0;
    await expect(search(t, "suya")).rejects.toMatchObject({ code: "NOT_SERVED" });
  });

  it("vendor-service down: UNAVAILABLE, logged without the query", async () => {
    const t = setup();
    for (let i = 0; i < 5; i++) t.fake.failNext("listCandidates", "transport");
    await expect(search(t, "stockfish secret words")).rejects.toMatchObject({
      code: "UNAVAILABLE",
    });
    expect(t.lines.join("\n")).not.toContain("stockfish");
  });

  it("a store whose profile cannot be read is left out, not shown without a name", async () => {
    const t = setup();
    const a = t.addVendor({ distanceM: 100, profileFails: true });
    const b = t.addVendor({ distanceM: 200 });
    await listProduct(t, a, { name: "Ogbono" });
    const keep = await listProduct(t, b, { name: "Ogbono" });
    expect((await search(t, "ogbono")).items.map((i) => i.productId)).toEqual([keep]);
  });
});

describe("hybrid: embeddings merged with RRF, full text when they are missing (§2)", () => {
  const vocabulary = { cassava: ["garri", "cassava", "eba"], fish: ["stockfish", "fish"] };

  it("finds by meaning once the job has made the embeddings; full text alone before", async () => {
    const embedder = fakeEmbedder(vocabulary);
    const t = setup({ embedder });
    const v = t.addVendor();
    const garri = await listProduct(t, v, { name: "Garri (white)" });
    await listProduct(t, v, { name: "Stockfish head" });
    // No embeddings yet: "cassava" matches no listing's words.
    expect((await search(t, "cassava")).items).toEqual([]);
    await runMinute(t.deps, uuidv7());
    expect(t.memory.state.jobs).toEqual([]);
    expect(t.memory.state.embeddings.size).toBe(2);
    const out = await search(t, "cassava");
    expect(must(out.items[0]).productId).toBe(garri);
  });

  it("the embedder failing at search time falls back to full text", async () => {
    const embedder = fakeEmbedder(vocabulary);
    const t = setup({ embedder });
    const v = t.addVendor();
    const id = await listProduct(t, v, { name: "Stockfish head" });
    await runMinute(t.deps, uuidv7());
    embedder.fail = true;
    expect((await search(t, "stockfish")).items.map((i) => i.productId)).toEqual([id]);
  });

  it("a failed job stays for a later try; an edit before it runs is embedded once, as edited", async () => {
    const embedder = fakeEmbedder(vocabulary);
    const t = setup({ embedder });
    const v = t.addVendor();
    const id = await listProduct(t, v, { name: "Garri" });
    embedder.fail = true;
    await runMinute(t.deps, uuidv7());
    expect(t.memory.state.jobs).toHaveLength(1);
    embedder.fail = false;
    await t.h.upsertProduct(
      {
        actor: t.actorOf(v),
        productId: id,
        locationId: v.locationId,
        name: "Garri yellow",
        category: "groceries",
        priceCents: 899,
        taxCategory: "basic_grocery",
        inStock: true,
        idempotencyKey: key(),
      },
      meta(),
    );
    t.advance(15 * 60_000);
    embedder.calls.length = 0;
    await runMinute(t.deps, uuidv7());
    expect(embedder.calls).toHaveLength(1);
    expect(embedder.calls[0]).toContain("Garri yellow");
    expect(t.memory.state.jobs).toEqual([]);
  });
});

describe("searchServices", () => {
  const trade = async (t: ReturnType<typeof setup>, over: Parameters<typeof t.addVendor>[0]) => {
    const v = t.addVendor({ kind: "service", ...over });
    const out = (await t.h.upsertService(
      {
        actor: t.actorOf(v),
        category: "plumbing",
        name: "Burst pipe repair",
        pricingType: "hourly",
        hourlyRateCents: 9000,
        calloutFeeCents: 6000,
        emergencyCalloutFeeCents: 12000,
        idempotencyKey: key(),
      },
      meta(),
    )) as { serviceId: string };
    return { v, serviceId: out.serviceId };
  };

  it("an emergency ranks the fastest arrival first and shows the emergency call-out fee", async () => {
    const t = setup();
    const near = await trade(t, { distanceM: 500, firstSlotMin: 300 });
    const fast = await trade(t, { distanceM: 6000, firstSlotMin: 30 });
    const at = new Date(t.now()).toISOString();
    const run = (emergency: boolean) =>
      t.h.searchServices(
        { need: "burst pipe", category: "plumbing", userPoint: HOME, at, emergency },
        meta(),
      ) as Promise<{ items: { serviceId: string; calloutFeeCents: number; arrivalAt?: string }[] }>;
    const urgent = await run(true);
    expect(urgent.items.map((i) => i.serviceId)).toEqual([fast.serviceId, near.serviceId]);
    expect(must(urgent.items[0]).calloutFeeCents).toBe(12000);
    expect(must(urgent.items[0]).arrivalAt).toBe(new Date(t.now() + 30 * 60_000).toISOString());
    const planned = await run(false);
    expect(planned.items.map((i) => i.serviceId)).toEqual([near.serviceId, fast.serviceId]);
    expect(must(planned.items[0]).calloutFeeCents).toBe(6000);
  });

  it("no trade serves the point: NOT_SERVED", async () => {
    const t = setup();
    await expect(
      t.h.searchServices(
        {
          need: "burst pipe",
          userPoint: HOME,
          at: new Date(t.now()).toISOString(),
          emergency: false,
        },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "NOT_SERVED" });
  });
});

describe("getRankingWeights", () => {
  it("the newest version of a category, NOT_FOUND without one", async () => {
    const t = setup();
    const w = {
      proximity: 0.5,
      eta: 0.1,
      price: 0.1,
      rating: 0.1,
      reliability: 0.1,
      familiarity: 0.1,
    };
    t.memory.seed((s) =>
      s.weights.set("plumbing", { version: 3, weights: w, emergencyWeights: w }),
    );
    await expect(t.h.getRankingWeights({ category: "plumbing" }, meta())).resolves.toEqual({
      category: "plumbing",
      version: 3,
      weights: w,
      emergencyWeights: w,
    });
    await expect(t.h.getRankingWeights({ category: "bakery" }, meta())).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });
});
