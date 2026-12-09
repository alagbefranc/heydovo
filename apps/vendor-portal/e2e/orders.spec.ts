import { expect, test } from "@playwright/test";

/**
 * The Orders page without a backend (D-198): the page and its routes are guarded before any call
 * leaves this Worker. The inbox itself, its actions and the role rules run against the real stack
 * (e2e-real/orders.spec.ts).
 */

for (const lang of ["en", "fr"] as const) {
  test(`a signed-out visit to Orders (${lang}) goes to sign-in`, async ({ page }) => {
    await page.goto(`/${lang}/orders`);
    await expect(page).toHaveURL((url) => url.pathname + url.search === `/${lang}/sign-in`);
  });
}

const ROUTES = ["listVendorOrders", "accept", "decline", "markReady", "verifyPickupCode"] as const;
const origin = (baseURL: string | undefined): string =>
  new URL(baseURL ?? "http://localhost:8796").origin;

for (const method of ROUTES) {
  test(`${method}: a cross-site POST is refused, and a signed-out one asks for a sign-in`, async ({
    request,
    baseURL,
  }) => {
    const path = `/api/order-booking-service/${method}`;
    const forged = await request.post(path, {
      headers: { origin: "https://evil.example" },
      data: { ref: "D4821", idempotencyKey: "k" },
    });
    expect(forged.status()).toBe(403);
    const signedOut = await request.post(path, {
      headers: { origin: origin(baseURL) },
      data: { ref: "D4821", idempotencyKey: "k" },
    });
    expect(signedOut.status()).toBe(401);
  });
}

test("proposeSubstitution is not routed from the portal (no product ids in the list yet)", async ({
  request,
  baseURL,
}) => {
  const res = await request.post("/api/order-booking-service/proposeSubstitution", {
    headers: { origin: origin(baseURL) },
    data: {},
  });
  expect(res.status()).toBe(404);
});
