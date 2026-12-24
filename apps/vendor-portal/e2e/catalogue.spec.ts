import { expect, test } from "@playwright/test";

/**
 * Products, Menu and Services without a backend (D-210): the page and its routes are guarded before
 * any call leaves this Worker. The list, the sheet, the photos and the role rules run against the
 * real stack (e2e-real/catalogue.spec.ts).
 */

for (const lang of ["en", "fr"] as const) {
  test(`a signed-out visit to the catalogue (${lang}) goes to sign-in`, async ({ page }) => {
    for (const path of ["catalogue", "catalogue/import"]) {
      await page.goto(`/${lang}/${path}`);
      await expect(page).toHaveURL((url) => url.pathname + url.search === `/${lang}/sign-in`);
    }
  });
}

const ROUTES = [
  "listVendorProducts",
  "listVendorServices",
  "getVendorProduct",
  "getVendorService",
  "upsertProduct",
  "upsertService",
  "setProductStock",
  "uploadProductImage",
  "getProductImages",
  "startImport",
  "addImportRows",
  "getImport",
  "listImports",
  "saveImportItem",
  "publishImport",
  "discardImport",
] as const;
const origin = (baseURL: string | undefined): string =>
  new URL(baseURL ?? "http://localhost:8796").origin;

for (const method of ROUTES) {
  test(`${method}: a cross-site POST is refused, and a signed-out one asks for a sign-in`, async ({
    request,
    baseURL,
  }) => {
    const path = `/api/catalogue-quotes-service/${method}`;
    const forged = await request.post(path, {
      headers: { origin: "https://evil.example" },
      data: { idempotencyKey: "k" },
    });
    expect(forged.status()).toBe(403);
    const signedOut = await request.post(path, {
      headers: { origin: origin(baseURL) },
      data: { idempotencyKey: "k" },
    });
    expect(signedOut.status()).toBe(401);
  });
}

test("the catalogue's other methods are not routed from the portal", async ({
  request,
  baseURL,
}) => {
  for (const method of [
    ...["searchProducts", "getProducts", "getRankingWeights"],
    // No page sends a file whole, and reading photos waits for the owner's decision.
    ...["bulkUpload", "addImportPage"],
  ]) {
    const res = await request.post(`/api/catalogue-quotes-service/${method}`, {
      headers: { origin: origin(baseURL) },
      data: {},
    });
    expect(res.status()).toBe(404);
  }
});
