import { expect, test } from "@playwright/test";

/**
 * Earnings without a backend: the page and its routes are guarded before any call leaves this
 * Worker. The figures, the payouts and who may see them run against the real wallet
 * (e2e-real/earnings.spec.ts).
 */

for (const lang of ["en", "fr"] as const) {
  test(`a signed-out visit to the earnings (${lang}) goes to sign-in`, async ({ page }) => {
    await page.goto(`/${lang}/earnings`);
    await expect(page).toHaveURL((url) => url.pathname + url.search === `/${lang}/sign-in`);
  });
}

const API = "/api/wallet-payments-service";
const origin = (baseURL: string | undefined): string =>
  new URL(baseURL ?? "http://localhost:8796").origin;

for (const method of ["getVendorStatement", "listVendorPayouts", "getVendorEarnings"] as const) {
  test(`${method}: a cross-site POST is refused, and a signed-out one asks for a sign-in`, async ({
    request,
    baseURL,
  }) => {
    const forged = await request.post(`${API}/${method}`, {
      headers: { origin: "https://evil.example" },
      data: {},
    });
    expect(forged.status()).toBe(403);
    const signedOut = await request.post(`${API}/${method}`, {
      headers: { origin: origin(baseURL) },
      data: {},
    });
    expect(signedOut.status()).toBe(401);
  });

  test(`${method}: never read by a GET`, async ({ request }) => {
    expect((await request.get(`${API}/${method}`)).status()).toBe(405);
  });
}

test("the wallet's other methods are not routed from the portal", async ({ request, baseURL }) => {
  for (const method of [
    "createConnectOnboardingLink",
    "runPayouts",
    "refund",
    "compensateVendor",
    "getLedger",
    "getCheckoutUrl",
  ]) {
    const res = await request.post(`${API}/${method}`, {
      headers: { origin: origin(baseURL) },
      data: {},
    });
    expect(res.status(), method).toBe(404);
  }
});
