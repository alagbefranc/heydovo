import { describe, expect, it } from "vitest";

import { parseCsv } from "../src/bulk";
import { uuidv7 } from "../src/lib/ids";
import { key, listProduct, meta, must, setup } from "./helpers";

const b64 = (text: string) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));

describe("parseCsv", () => {
  it("reads quoted fields, doubled quotes, commas and newlines inside quotes, CRLF", () => {
    expect(parseCsv('a,b\r\n"x, y","say ""hi""\nthere"\r\n')).toEqual([
      ["a", "b"],
      ["x, y", 'say "hi"\nthere'],
    ]);
  });

  it("refuses an unclosed quote", () => {
    expect(() => parseCsv('a\n"open')).toThrow();
  });
});

describe("bulkUpload (all or nothing, row-level errors)", () => {
  const header = "name,category,priceCents,taxCategory,inStock,salePriceCents,productId";

  it("applies every row when all are valid, creating and updating", async () => {
    const t = setup();
    const v = t.addVendor();
    const existing = await listProduct(t, v, { name: "Old name" });
    const csv = [
      header,
      "Garri,groceries,899,basic_grocery,true,,",
      `"Egusi, ground",groceries,1299,basic_grocery,false,999,`,
      `Renamed,groceries,500,basic_grocery,true,,${existing}`,
    ].join("\n");
    const out = await t.h.bulkUpload(
      {
        actor: t.actorOf(v),
        locationId: v.locationId,
        format: "csv",
        contentBase64: b64(csv),
        idempotencyKey: key(),
      },
      meta(),
    );
    expect(out).toEqual({ applied: true, created: 2, updated: 1, errors: [] });
    expect(t.memory.state.products.map((p) => p.name).sort()).toEqual([
      "Egusi, ground",
      "Garri",
      "Renamed",
    ]);
  });

  it("with any bad row applies nothing and names each row and field", async () => {
    const t = setup();
    const v = t.addVendor();
    const csv = [
      header,
      "Garri,groceries,899,basic_grocery,true,,",
      ",groceries,abc,basic_grocery,maybe,,",
      "Rice,groceries,500,basic_grocery,true,700,",
    ].join("\n");
    const out = (await t.h.bulkUpload(
      {
        actor: t.actorOf(v),
        locationId: v.locationId,
        format: "csv",
        contentBase64: b64(csv),
        idempotencyKey: key(),
      },
      meta(),
    )) as { applied: boolean; errors: { row: number; field?: string }[] };
    expect(out.applied).toBe(false);
    expect(out.errors).toEqual([
      { row: 3, field: "name", message: "invalid" },
      { row: 3, field: "priceCents", message: "invalid" },
      { row: 3, field: "inStock", message: "invalid" },
      { row: 4, field: "salePriceCents", message: "must be below the price" },
    ]);
    expect(t.memory.state.products).toEqual([]);
  });

  it("an unknown column, a missing one, no rows, and XLSX are refused", async () => {
    const t = setup();
    const v = t.addVendor();
    const run = (contentBase64: string, format: "csv" | "xlsx" = "csv") =>
      t.h.bulkUpload(
        {
          actor: t.actorOf(v),
          locationId: v.locationId,
          format,
          contentBase64,
          idempotencyKey: key(),
        },
        meta(),
      );
    await expect(run(b64("name,colour\nx,y"))).resolves.toMatchObject({
      applied: false,
      errors: [
        { row: 1, field: "colour", message: "unknown column" },
        { row: 1, field: "category", message: "missing column" },
        { row: 1, field: "priceCents", message: "missing column" },
        { row: 1, field: "taxCategory", message: "missing column" },
        { row: 1, field: "inStock", message: "missing column" },
      ],
    });
    await expect(run(b64(header))).resolves.toMatchObject({
      applied: false,
      errors: [{ row: 1, message: "no rows" }],
    });
    await expect(run(b64("x"), "xlsx")).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    expect(t.memory.state.products).toEqual([]);
  });

  it("an update row keeps every column the file does not name (images, brand, sale, active)", async () => {
    const t = setup();
    const v = t.addVendor();
    const productId = await listProduct(t, v, {
      brand: "Ola",
      description: "Fine white garri",
      stockQty: 40,
      active: false,
    });
    t.memory.seed((s) => {
      must(s.products[0]).imageKeys = ["vendor/x/1.jpg"];
    });
    const csv = [
      "productId,name,category,priceCents,taxCategory,inStock",
      `${productId},Garri,groceries,950,basic_grocery,true`,
    ].join("\n");
    const out = await t.h.bulkUpload(
      {
        actor: t.actorOf(v),
        locationId: v.locationId,
        format: "csv",
        contentBase64: b64(csv),
        idempotencyKey: key(),
      },
      meta(),
    );
    expect(out).toMatchObject({ applied: true, updated: 1 });
    expect(t.memory.state.products[0]).toMatchObject({
      priceCents: 950,
      imageKeys: ["vendor/x/1.jpg"],
      brand: "Ola",
      description: "Fine white garri",
      stockQty: 40,
      active: false,
    });
  });

  it("a row breaking the sale rules against what is held, or a bad window, is a row error", async () => {
    const t = setup();
    const v = t.addVendor();
    const productId = await listProduct(t, v, { salePriceCents: 700 });
    const head = "productId,name,category,priceCents,taxCategory,inStock,saleStartsAt,saleEndsAt";
    const run = (row: string) =>
      t.h.bulkUpload(
        {
          actor: t.actorOf(v),
          locationId: v.locationId,
          format: "csv",
          contentBase64: b64([head, row].join("\n")),
          idempotencyKey: key(),
        },
        meta(),
      );
    // The price drops to or below the sale price the product already has.
    await expect(run(`${productId},Garri,groceries,650,basic_grocery,true,,`)).resolves.toEqual({
      applied: false,
      created: 0,
      updated: 0,
      errors: [{ row: 2, field: "priceCents", message: "must be above the sale price" }],
    });
    await expect(
      run(
        ",Rice,groceries,500,basic_grocery,true,2026-12-10T00:00:00.000Z,2026-12-09T00:00:00.000Z",
      ),
    ).resolves.toEqual({
      applied: false,
      created: 0,
      updated: 0,
      errors: [{ row: 2, field: "saleEndsAt", message: "must be after the start" }],
    });
    expect(t.memory.state.products.map((p) => p.priceCents)).toEqual([899]);
  });

  it("a product id of the vendor's other store is a row error, never moved", async () => {
    const t = setup();
    const v = t.addVendor();
    const other = { ...v, locationId: uuidv7() };
    v.otherLocationIds = [other.locationId];
    const theirs = await listProduct(t, other);
    const csv = [header, `Moved,groceries,100,basic_grocery,true,,${theirs}`].join("\n");
    await expect(
      t.h.bulkUpload(
        {
          actor: t.actorOf(v, { locationIds: [v.locationId, other.locationId] }),
          locationId: v.locationId,
          format: "csv",
          contentBase64: b64(csv),
          idempotencyKey: key(),
        },
        meta(),
      ),
    ).resolves.toEqual({
      applied: false,
      created: 0,
      updated: 0,
      errors: [{ row: 2, field: "productId", message: "belongs to another location" }],
    });
    expect(t.memory.state.products.map((p) => [p.name, p.locationId])).toEqual([
      ["Garri (white)", other.locationId],
    ]);
  });

  it("another vendor's product id in a row is NOT_FOUND for the whole file", async () => {
    const t = setup();
    const a = t.addVendor();
    const b = t.addVendor();
    const theirs = await listProduct(t, a);
    const csv = [header, `Mine now,groceries,100,basic_grocery,true,,${theirs}`].join("\n");
    await expect(
      t.h.bulkUpload(
        {
          actor: t.actorOf(b),
          locationId: b.locationId,
          format: "csv",
          contentBase64: b64(csv),
          idempotencyKey: key(),
        },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(t.memory.state.products.map((p) => p.name)).toEqual(["Garri (white)"]);
  });
});
