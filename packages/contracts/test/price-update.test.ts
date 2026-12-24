import { describe, expect, it } from "vitest";

import { BULK_NEW_COLUMNS, BULK_PRICE_COLUMNS, catalogueQuotesMethods } from "../src";

/**
 * A spreadsheet price update may send only the price for a product the store already has (the
 * owner, 2026-12-24, D-241).
 */
const { bulkUpload, listVendorProducts, upsertProduct } = catalogueQuotesMethods;

describe("the columns a bulkUpload file must name", () => {
  it("only the price for products the store already has", () => {
    expect(BULK_PRICE_COLUMNS).toEqual(["productId", "priceCents"]);
  });

  it("a new product still needs what every product has", () => {
    expect(BULK_NEW_COLUMNS).toEqual(["name", "category", "priceCents", "taxCategory", "inStock"]);
  });

  it("every one is a field of upsertProduct, and the new product's are its required ones", () => {
    const { shape } = upsertProduct.input;
    for (const column of [...BULK_PRICE_COLUMNS, ...BULK_NEW_COLUMNS])
      expect(Object.keys(shape)).toContain(column);
    for (const column of BULK_NEW_COLUMNS)
      expect(shape[column].safeParse(undefined).success, column).toBe(false);
    expect(shape.productId.safeParse(undefined).success).toBe(true);
  });

  it("the contract says it where the method is read", () => {
    for (const column of BULK_PRICE_COLUMNS) expect(bulkUpload.note).toContain(`\`${column}\``);
  });
});

describe("the brand in the store's list rows", () => {
  const { element } = listVendorProducts.output.shape.items;
  const row = {
    productId: "0193a5b0-7c3e-7d2a-9f41-000000000007",
    locationId: "0193a5b0-7c3e-7d2a-9f41-000000000003",
    name: "Garri 2 kg",
    category: "groceries_african",
    priceCents: 899,
    inStock: true,
    active: true,
    updatedAt: "2026-12-24T15:42:00Z",
  };

  it("is optional: a list without it still reads", () => {
    expect(element.parse(row)).toEqual(row);
  });

  it("is kept when sent, in the same shape as a product's brand", () => {
    expect(element.parse({ ...row, brand: "Ola-Ola" })).toEqual({ ...row, brand: "Ola-Ola" });
    expect(element.safeParse({ ...row, brand: "" }).success).toBe(false);
    expect(element.safeParse({ ...row, brand: "x".repeat(81) }).success).toBe(false);
  });
});
