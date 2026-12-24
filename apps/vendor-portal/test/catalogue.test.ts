import { PRODUCT_IMAGES_MAX, RPC, webInput } from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import {
  PHOTOS_MAX,
  type Product,
  type ProductForm,
  type Service,
  type ServiceForm,
  IMPORT_ENABLED,
  catalogueHref,
  centsText,
  defaultTax,
  fitWithin,
  importHref,
  isSame,
  listCall,
  photoBatches,
  productBody,
  productErrors,
  productForm,
  readPhotos,
  readProduct,
  readProducts,
  readService,
  readServices,
  readUpload,
  serviceBody,
  serviceErrors,
  serviceForm,
  rowOfProduct,
  rowOfService,
  shownBody,
  shownState,
  stockBody,
  uploadBody,
  withLocations,
} from "../src/lib/catalogue";
import {
  CATALOGUE_TEXT,
  catalogueErrorText,
  catalogueWords,
  photoErrorText,
  servicePrice,
} from "../src/lib/catalogue-i18n";

const ID = "0190c5a0-0000-7000-8000-000000000001";
const AT = "0190c5a0-0000-7000-8000-0000000000a1";
const KEY = "0190c5a0-0000-7000-8000-0000000000ff";
const PHOTO = "v/0190c5a0/p/1.jpg";

/** The method's own input, as the gateway checks it (the actor is the gateway's to add). */
const METHODS = RPC["catalogue-quotes-service"];
const accepted = (method: keyof typeof METHODS, body: unknown): unknown =>
  webInput(METHODS[method]).parse(body);

const PRODUCT: Product = {
  productId: ID,
  locationId: AT,
  name: "Puna yam",
  description: "Sold by the tuber.",
  category: "groceries",
  brand: "Ghana Fresh",
  sizeLabel: "about 5 lb",
  unit: "each",
  priceCents: 1899,
  salePriceCents: 1599,
  saleStartsAt: "2026-12-01T06:00:00.000Z",
  saleEndsAt: "2026-12-31T06:00:00.000Z",
  taxCategory: "grocery",
  inStock: true,
  stockQty: 12,
  imageKeys: [PHOTO, "v/0190c5a0/p/2.jpg"],
  active: true,
};
const SERVICE: Service = {
  serviceId: ID,
  category: "home_services",
  name: "Unblock a drain",
  description: "Kitchen or bath.",
  pricingType: "hourly",
  hourlyRateCents: 12000,
  minHours: 1.5,
  calloutFeeCents: 8900,
  emergencyCalloutFeeCents: 14900,
  afterHoursMultiplierBps: 15000,
  active: true,
};

const product = (over: Partial<ProductForm> = {}): ProductForm => ({
  ...productForm(undefined, { lang: "en", locationId: AT, tax: "grocery" }),
  name: "Puna yam",
  price: "18.99",
  ...over,
});
const service = (over: Partial<ServiceForm> = {}): ServiceForm => ({
  ...serviceForm(undefined, "en"),
  name: "Unblock a drain",
  price: "120",
  ...over,
});

describe("reading the catalogue, field by field", () => {
  const ROW = {
    productId: ID,
    locationId: AT,
    name: "Puna yam",
    category: "groceries",
    sizeLabel: "about 5 lb",
    priceCents: 1899,
    inStock: true,
    imageKey: PHOTO,
    active: true,
    updatedAt: "2026-12-20T00:00:00.000Z",
  };

  it("reads a page of products, and leaves out a row it cannot read", () => {
    const read = readProducts({ items: [ROW, { ...ROW, name: 7 }, null], nextCursor: "next" });
    expect(read?.nextCursor).toBe("next");
    expect(read?.items).toEqual([
      {
        id: ID,
        locationId: AT,
        name: "Puna yam",
        sizeLabel: "about 5 lb",
        priceCents: 1899,
        salePriceCents: undefined,
        inStock: true,
        imageKey: PHOTO,
        active: true,
      },
    ]);
    expect(readProducts({ items: [] })).toEqual({ items: [], nextCursor: undefined });
    expect(readProducts({})).toBeUndefined();
    expect(readProducts(null)).toBeUndefined();
  });

  it("reads a page of services", () => {
    const read = readServices({
      items: [
        {
          serviceId: ID,
          category: "home_services",
          name: "Unblock a drain",
          pricingType: "hourly",
          hourlyRateCents: 12000,
          calloutFeeCents: 8900,
          active: false,
          updatedAt: ROW.updatedAt,
        },
        { serviceId: ID, name: "Odd", pricingType: "barter", calloutFeeCents: 0, active: true },
      ],
    });
    expect(read?.items).toEqual([
      {
        id: ID,
        name: "Unblock a drain",
        pricingType: "hourly",
        priceCents: undefined,
        hourlyRateCents: 12000,
        calloutFeeCents: 8900,
        active: false,
      },
    ]);
  });

  it("reads one product and one service whole; anything unreadable is no product", () => {
    expect(readProduct({ ...PRODUCT, updatedAt: ROW.updatedAt })).toEqual(PRODUCT);
    expect(readService({ ...SERVICE, updatedAt: ROW.updatedAt })).toEqual(SERVICE);
    const { brand: _brand, stockQty: _qty, ...bare } = PRODUCT;
    expect(readProduct(bare)).toEqual(bare);
    // An optional field that cannot be read would be cleared by the next save: refuse the whole.
    expect(readProduct({ ...PRODUCT, brand: 4 })).toBeUndefined();
    expect(readProduct({ ...PRODUCT, imageKeys: "x" })).toBeUndefined();
    expect(readService({ ...SERVICE, minHours: "1" })).toBeUndefined();
    expect(readService({ ...SERVICE, calloutFeeCents: undefined })).toBeUndefined();
  });

  it("a saved one is the row the list would read", () => {
    const row = readProducts({ items: [{ ...PRODUCT, imageKey: PRODUCT.imageKeys[0] }] });
    expect(row?.items).toEqual([rowOfProduct(PRODUCT)]);
    expect(readServices({ items: [SERVICE] })?.items).toEqual([rowOfService(SERVICE)]);
  });

  it("reads the store's locations with a name a person knows: the street, then the city", () => {
    expect(
      withLocations({
        locations: [
          { locationId: AT, address: { line1: "480 Ellice Ave", city: "Winnipeg" } },
          { locationId: ID, address: { city: "Brandon" } },
          { locationId: 3 },
        ],
      }),
    ).toEqual([
      { id: AT, label: "480 Ellice Ave, Winnipeg" },
      { id: ID, label: "Brandon" },
    ]);
    expect(withLocations(undefined)).toEqual([]);
  });
});

describe("listCall: what each tab asks for", () => {
  it("asks for the tab's status, or everything, a page at a time", () => {
    expect(listCall("product", "all")).toEqual({
      path: "/api/catalogue-quotes-service/listVendorProducts",
      body: { page: { limit: 25 } },
    });
    expect(listCall("product", "in", "next").body).toEqual({
      status: ["active"],
      page: { limit: 25, cursor: "next" },
    });
    expect(listCall("product", "out").body).toMatchObject({ status: ["out_of_stock"] });
    expect(listCall("service", "hidden")).toMatchObject({
      path: "/api/catalogue-quotes-service/listVendorServices",
      body: { status: ["inactive"] },
    });
    for (const tab of ["all", "in", "out", "hidden"] as const)
      accepted("listVendorProducts", listCall("product", tab, "c").body);
    for (const tab of ["all", "in", "hidden"] as const)
      accepted("listVendorServices", listCall("service", tab, "c").body);
  });
});

describe("the product form", () => {
  it("a new one is in stock, at the store's location, with the tax type given", () => {
    expect(productForm(undefined, { lang: "en", locationId: AT, tax: "" })).toEqual({
      locationId: AT,
      name: "",
      size: "",
      price: "",
      sale: "",
      brand: "",
      description: "",
      tax: "",
      state: "in",
    });
  });

  it("an edit starts from what is held, in the page's language", () => {
    const form = productForm(PRODUCT, { lang: "fr", locationId: "x", tax: "general" });
    expect(form).toMatchObject({ price: "18,99", sale: "15,99", tax: "grocery", locationId: AT });
    expect(form.state).toBe("in");
    const other = { lang: "en", locationId: AT, tax: "" } as const;
    expect(productForm({ ...PRODUCT, inStock: false }, other).state).toBe("out");
    expect(productForm({ ...PRODUCT, active: false }, other).state).toBe("hidden");
  });

  it("asks for a name, a price and a tax type, and says what is wrong with the rest", () => {
    expect(productErrors(product())).toEqual({});
    expect(productErrors(product({ name: " ", price: "", tax: "" }))).toEqual({
      name: "errName",
      price: "errPrice",
      tax: "errTax",
    });
    expect(productErrors(product({ name: "x".repeat(121) }))).toEqual({ name: "errLong" });
    expect(productErrors(product({ size: "x".repeat(41) }))).toEqual({ size: "errLong" });
    expect(productErrors(product({ brand: "x".repeat(81) }))).toEqual({ brand: "errLong" });
    expect(productErrors(product({ description: "x".repeat(1001) }))).toEqual({
      description: "errLong",
    });
    // The sale price is below the price (the service refuses it otherwise).
    expect(productErrors(product({ sale: "18.99" }))).toEqual({ sale: "errSale" });
    expect(productErrors(product({ sale: "abc" }))).toEqual({ sale: "errPrice" });
    expect(productErrors(product({ sale: "15" }))).toEqual({});
  });
});

describe("productBody: the whole listing, as upsertProduct takes it", () => {
  const options = { category: "groceries", key: KEY };

  it("a new product carries only what was typed, and never a photo", () => {
    const body = productBody(product({ size: " 10 lb " }), undefined, options);
    expect(body).toEqual({
      locationId: AT,
      name: "Puna yam",
      category: "groceries",
      sizeLabel: "10 lb",
      priceCents: 1899,
      taxCategory: "grocery",
      inStock: true,
      active: true,
      idempotencyKey: KEY,
    });
    accepted("upsertProduct", body);
  });

  it("an untouched edit sends every field back as it is held, and leaves the photos alone", () => {
    const form = productForm(PRODUCT, { lang: "en", locationId: AT, tax: "" });
    const body = productBody(form, PRODUCT, options);
    const { imageKeys: _photos, ...rest } = PRODUCT;
    expect(body).toEqual({ ...rest, idempotencyKey: KEY });
    accepted("upsertProduct", body);
  });

  it("a field emptied is cleared; a sale price taken off takes its dates with it", () => {
    const form = productForm(PRODUCT, { lang: "en", locationId: AT, tax: "" });
    const body = productBody({ ...form, brand: "", description: " ", sale: "" }, PRODUCT, options);
    for (const gone of ["brand", "description", "salePriceCents", "saleStartsAt", "saleEndsAt"])
      expect(body).not.toHaveProperty(gone);
    expect(body).toHaveProperty("unit", "each");
  });

  it("sends the photos only when one was taken off", () => {
    const form = productForm(PRODUCT, { lang: "en", locationId: AT, tax: "" });
    const body = productBody(form, PRODUCT, { ...options, imageKeys: [PHOTO] });
    expect(body).toHaveProperty("imageKeys", [PHOTO]);
    accepted("upsertProduct", body);
  });

  it("sold out keeps it on the list; hidden keeps its stock; back in stock drops a count of 0", () => {
    const form = productForm(PRODUCT, { lang: "en", locationId: AT, tax: "" });
    expect(productBody({ ...form, state: "out" }, PRODUCT, options)).toMatchObject({
      inStock: false,
      active: true,
    });
    expect(
      productBody({ ...form, state: "hidden" }, { ...PRODUCT, inStock: false }, options),
    ).toMatchObject({ inStock: false, active: false });
    const none = { ...PRODUCT, inStock: false, stockQty: 0 };
    // Orders are refused on a count of 0, so "in stock" cannot keep it (D-209 item 3).
    expect(productBody({ ...form, state: "in" }, none, options)).not.toHaveProperty("stockQty");
    expect(productBody({ ...form, state: "out" }, none, options)).toHaveProperty("stockQty", 0);
  });
});

describe("the service form", () => {
  it("starts at a fixed price, and an edit starts from what is held", () => {
    expect(serviceForm(undefined, "en")).toMatchObject({ pricing: "fixed", state: "in" });
    expect(serviceForm(SERVICE, "en")).toEqual({
      name: "Unblock a drain",
      pricing: "hourly",
      price: "120.00",
      minHours: "1.5",
      callout: "89.00",
      emergency: "149.00",
      description: "Kitchen or bath.",
      state: "in",
    });
    expect(serviceForm({ ...SERVICE, calloutFeeCents: 0 }, "en").callout).toBe("");
  });

  it("asks for a price unless the customer gets a quote", () => {
    expect(serviceErrors(service())).toEqual({});
    expect(serviceErrors(service({ name: "", price: "" }))).toEqual({
      name: "errName",
      price: "errPrice",
    });
    expect(serviceErrors(service({ pricing: "quote", price: "" }))).toEqual({});
    expect(serviceErrors(service({ callout: "x", emergency: "y" }))).toEqual({
      callout: "errPrice",
      emergency: "errPrice",
    });
    // $0 is an answer for a fee, never for a price.
    expect(serviceErrors(service({ callout: "0", emergency: "0" }))).toEqual({});
    expect(serviceErrors(service({ price: "0" }))).toEqual({ price: "errPrice" });
    // A roof costs more than the set-up form's $10,000.
    expect(serviceErrors(service({ price: "14500" }))).toEqual({});
    expect(serviceErrors(service({ price: "100000" }))).toEqual({ price: "errPrice" });
  });

  it("sends the one price its way of charging needs, as upsertService takes it", () => {
    const options = { category: "home_services", key: KEY };
    const fixed = serviceBody(service({ minHours: "2" }), undefined, options);
    expect(fixed).toEqual({
      category: "home_services",
      name: "Unblock a drain",
      pricingType: "fixed",
      priceCents: 12000,
      calloutFeeCents: 0,
      active: true,
      idempotencyKey: KEY,
    });
    const hourly = serviceBody(
      service({ pricing: "hourly", minHours: "1.5", callout: "89" }),
      undefined,
      options,
    );
    expect(hourly).toMatchObject({
      pricingType: "hourly",
      hourlyRateCents: 12000,
      minHours: 1.5,
      calloutFeeCents: 8900,
    });
    expect(hourly).not.toHaveProperty("priceCents");
    const quote = serviceBody(service({ pricing: "quote" }), undefined, options);
    expect(quote).not.toHaveProperty("priceCents");
    expect(quote).not.toHaveProperty("hourlyRateCents");
    for (const body of [fixed, hourly, quote]) accepted("upsertService", body);
  });

  it("an untouched edit sends every field back, the after-hours rate included", () => {
    const body = serviceBody(serviceForm(SERVICE, "en"), SERVICE, { category: "x", key: KEY });
    expect(body).toEqual({ ...SERVICE, idempotencyKey: KEY });
    accepted("upsertService", body);
  });
});

describe("shownBody: hidden or shown from the list, and nothing else", () => {
  it("sends every field back as it is held, whatever the form would make of it", () => {
    // More than the form takes, a count of 0, a name with a space: none of it is this change's.
    const held: Product = { ...PRODUCT, name: "Yam ", priceCents: 50_000_000, stockQty: 0 };
    const { imageKeys: _kept, ...fields } = held;
    const body = shownBody(held, false, KEY);
    expect(body).toEqual({ ...fields, active: false, idempotencyKey: KEY });
    accepted("upsertProduct", { ...body, name: "Yam" });
  });

  it("a service keeps both its prices", () => {
    const held: Service = { ...SERVICE, priceCents: 9000, hourlyRateCents: 11_000 };
    const body = shownBody(held, true, KEY);
    expect(body).toEqual({ ...held, active: true, idempotencyKey: KEY });
    accepted("upsertService", body);
  });
});

describe("stock and photos", () => {
  it("setProductStock changes the stock and nothing else", () => {
    const body = stockBody(ID, false, KEY);
    expect(body).toEqual({ productId: ID, inStock: false, idempotencyKey: KEY });
    accepted("setProductStock", body);
  });

  it("asks for the photos twenty at a time, each once, and only the ones not here yet", () => {
    const rows = Array.from({ length: 25 }, (_, i) => ({ id: ID, imageKey: `k${String(i)}` }));
    const batches = photoBatches(
      [...rows, ...rows.slice(0, 1), { id: ID, imageKey: undefined }],
      new Set(["k1"]),
    );
    expect(batches.map((b) => b.length)).toEqual([20, 4]);
    expect(batches[0]?.[0]).toEqual({ productId: ID, imageKey: "k0" });
    for (const images of batches) accepted("getProductImages", { images });
  });

  it("reads the small copies as data URLs, JPEG only", () => {
    expect(
      readPhotos({
        items: [
          { imageKey: "k0", contentType: "image/jpeg", contentBase64: "/9j/" },
          { imageKey: "k1", contentType: "image/svg+xml", contentBase64: "PHN2Zz4=" },
          { imageKey: "k2", contentType: "image/jpeg", contentBase64: 'x" onerror="' },
        ],
      }),
    ).toEqual(new Map([["k0", "data:image/jpeg;base64,/9j/"]]));
    expect(readPhotos(null).size).toBe(0);
  });

  it("sends a photo as the JPEG the page made of it, and reads back the product's photos", () => {
    const body = uploadBody(ID, "/9j/4AAQSkZJRgABAQ==", KEY);
    expect(body).toEqual({
      productId: ID,
      contentType: "image/jpeg",
      contentBase64: "/9j/4AAQSkZJRgABAQ==",
      idempotencyKey: KEY,
    });
    accepted("uploadProductImage", body);
    expect(readUpload({ productId: ID, imageKey: "a", imageKeys: ["b", "a"] })).toEqual(["b", "a"]);
    expect(readUpload({ productId: ID })).toBeUndefined();
    expect(PHOTOS_MAX).toBe(PRODUCT_IMAGES_MAX);
  });

  it("shrinks to 1600 px on the long side and never enlarges", () => {
    expect(fitWithin(4000, 3000, 1600)).toEqual({ width: 1600, height: 1200 });
    expect(fitWithin(3000, 4000, 1600)).toEqual({ width: 1200, height: 1600 });
    expect(fitWithin(800, 600, 1600)).toEqual({ width: 800, height: 600 });
    expect(fitWithin(5000, 1, 1600)).toEqual({ width: 1600, height: 1 });
  });
});

describe("small rules", () => {
  it("writes cents the way the field takes them back", () => {
    expect(centsText(1899, "en")).toBe("18.99");
    expect(centsText(1899, "fr")).toBe("18,99");
    expect(centsText(5, "en")).toBe("0.05");
    expect(centsText(undefined, "en")).toBe("");
  });

  it("takes the tax type for granted only where one is right for nearly everything", () => {
    expect(defaultTax("restaurant")).toBe("prepared_food");
    expect(defaultTax("other")).toBe("general");
    // A grocer sells both kinds: the vendor says which (a wrong one costs money).
    expect(defaultTax("grocer")).toBe("");
    expect(defaultTax("specialty")).toBe("");
    expect(defaultTax(undefined)).toBe("");
  });

  it("knows when a form was changed", () => {
    expect(isSame(product(), product())).toBe(true);
    expect(isSame(product(), product({ name: "Yam" }))).toBe(false);
  });

  it("names a row's state: hidden wins over the stock", () => {
    expect(shownState({ active: true, inStock: true })).toBe("in");
    expect(shownState({ active: true, inStock: false })).toBe("out");
    expect(shownState({ active: false, inStock: true })).toBe("hidden");
  });

  it("says a service's price the way it is charged", () => {
    const row = { priceCents: undefined, hourlyRateCents: undefined, calloutFeeCents: 0 };
    expect(servicePrice("en", { ...row, pricingType: "fixed", priceCents: 6000 })).toBe("$60.00");
    expect(
      servicePrice("en", {
        ...row,
        pricingType: "hourly",
        hourlyRateCents: 12000,
        calloutFeeCents: 8900,
      }),
    ).toBe("$120.00 an hour + $89.00 call-out");
    expect(servicePrice("en", { ...row, pricingType: "quote" })).toBe("Quote");
  });

  it("opens the page for an approved store only, behind its flag", () => {
    expect(catalogueHref("en", "approved", true)).toBe("/en/catalogue");
    expect(catalogueHref("fr", "approved", true)).toBe("/fr/catalogue");
    // The service answers an approved store only: a paused or closed one cannot read its list.
    for (const s of ["applied", "under_review", "paused", "rejected", "closed"] as const)
      expect(catalogueHref("en", s, true)).toBeUndefined();
    expect(catalogueHref("en", undefined, true)).toBeUndefined();
    expect(catalogueHref("en", "approved", false)).toBeUndefined();
  });

  it("opens adding many at once behind its own flag, where the list itself is open", () => {
    expect(importHref("fr", "approved", { list: true, many: true })).toBe("/fr/catalogue/import");
    expect(importHref("fr", "approved", { list: true, many: false })).toBeUndefined();
    expect(importHref("fr", "approved", { list: false, many: true })).toBeUndefined();
    expect(importHref("fr", "paused", { list: true, many: true })).toBeUndefined();
    // Off unless a build turns it on.
    expect(IMPORT_ENABLED).toBe(false);
  });
});

describe("the words", () => {
  it("has every key and the same blanks in both languages", () => {
    const { en, fr } = CATALOGUE_TEXT;
    expect(Object.keys(fr).sort()).toEqual(Object.keys(en).sort());
    const blanks = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
    for (const key of Object.keys(en) as (keyof typeof en)[])
      expect(blanks(fr[key]), key).toEqual(blanks(en[key]));
  });

  it("French puts a hard space before ? ! : ;", () => {
    for (const [key, text] of Object.entries(CATALOGUE_TEXT.fr)) {
      expect(text, key).not.toMatch(/ [?!:;»]/);
      expect(text, key).not.toMatch(/[^\u00a0][?!;]/);
    }
  });

  it("calls the page what the store calls it: products, a menu, services", () => {
    expect(catalogueWords("en", "product", "store").title).toBe("Products");
    expect(catalogueWords("en", "product", "food").title).toBe("Menu");
    expect(catalogueWords("en", "service", "onsite").title).toBe("Services");
    // Before the niche is known on this device, the store's kind decides.
    expect(catalogueWords("fr", "service", undefined).title).toBe("Services");
    expect(catalogueWords("fr", "product", undefined).title).toBe("Produits");
  });

  it("says what went wrong in words, never a code", () => {
    for (const code of ["RESTRICTED_ITEM", "NOT_FOUND", "FORBIDDEN", "NOT_ELIGIBLE", "NEW_CODE"]) {
      const text = catalogueErrorText("en", code);
      expect(text.length).toBeGreaterThan(10);
      expect(text).not.toContain(code);
    }
    expect(catalogueErrorText("en", "FORBIDDEN")).toMatch(/owner|manager/i);
    // A photo refused says why: too many here, too many today, not a picture.
    const codes = ["CONFLICT", "RATE_LIMITED", "VALIDATION_FAILED", "UNAVAILABLE"];
    const refused = codes.map((code) => photoErrorText("en", code));
    expect(new Set(refused).size).toBe(4);
    for (const code of codes) expect(refused.join()).not.toContain(code);
  });
});
