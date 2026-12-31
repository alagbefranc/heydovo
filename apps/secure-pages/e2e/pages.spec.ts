import { type Page, expect, test } from "@playwright/test";

import { MESSAGES } from "../src/lib/i18n";
import {
  CHALLENGE,
  DROPPED,
  ONE_CARD,
  ORDER,
  PAGE,
  type Routes,
  TOKEN,
  VISA,
  err,
  expectAccessible,
  expectNoCspViolations,
  fakeServices,
  view,
  watchCsp,
} from "./fake";

/**
 * The secure pages end to end, on the real Worker build: each purpose's happy path and its
 * failure states, EN and FR, axe AA on every screen reached, CSP violations failing the test, and
 * the PIN and the token never leaving where they belong.
 */

const en = MESSAGES.en;
const fr = MESSAGES.fr;
const AUTH = "auth-security-service";

test("every page response carries the security headers and a per-request nonce", async ({
  request,
}) => {
  const a = await request.get(PAGE);
  const b = await request.get(PAGE);
  expect(a.status()).toBe(200);
  const h = a.headers();
  expect(h["cache-control"]).toBe("no-store, no-transform");
  expect(h["referrer-policy"]).toBe("no-referrer");
  expect(h["x-frame-options"]).toBe("DENY");
  expect(h["x-robots-tag"]).toBe("noindex, nofollow");
  expect(h["set-cookie"]).toBeUndefined();
  const csp = h["content-security-policy"] ?? "";
  expect(csp).toMatch(/script-src 'self' 'nonce-[A-Za-z0-9+/=]+' 'strict-dynamic'/);
  expect(csp).not.toContain("unsafe-inline");
  expect(csp).not.toContain("unsafe-eval");
  expect(csp).toContain("frame-ancestors 'none'");
  expect(b.headers()["content-security-policy"]).not.toBe(csp);
  // Nothing outside /l/ is served.
  expect((await request.get("/")).status()).toBe(404);
});

test("Stripe's return pages and not-found: the app's shell, both languages, no call", async ({
  page,
}) => {
  const calls: string[] = [];
  page.on("request", (r) => {
    if (r.url().includes("/l/api/")) calls.push(r.url());
  });
  const csp = await watchCsp(page);
  for (const [path, title, status] of [
    ["/l/paid?session_id=cs_test_1", en.paidTitle, 200],
    ["/l/pay-cancelled", en.payCancelledTitle, 200],
    // The pay page's address once the token is out of it, as a reload finds it (D-152 amendment).
    ["/l/pay", en.payReloadTitle, 200],
    ["/l/_not-found", en.invalidTitle, 404],
  ] as const) {
    const res = await page.goto(path);
    expect(res?.status()).toBe(status);
    expect(res?.headers()["content-security-policy"]).toMatch(/'nonce-/);
    expect(res?.headers()["cache-control"]).toBe("no-store, no-transform");
    // The app's shell: the wordmark in the header, the state's sketch, English then French.
    await expect(page.locator("header .hd-wordmark")).toBeVisible();
    await expectSketch(page);
    await expect(page.locator("h1")).toHaveText(title);
    await expect(page.locator("[lang='fr-CA'] h2")).toBeVisible();
    await expectAccessible(page);
    await expectNoCspViolations(page, csp);
  }
  expect(calls).toEqual([]);
});

test("a return address carrying Stripe's client secret ends on its bare address (Task 2)", async ({
  page,
}) => {
  for (const [path, bare, title] of [
    [
      "/l/paid?payment_intent=pi_1&payment_intent_client_secret=pi_1_secret_x&redirect_status=succeeded",
      "/l/paid",
      en.paidTitle,
    ],
    [
      "/l/vault?setup_intent=seti_1&setup_intent_client_secret=seti_1_secret_x",
      "/l/vault",
      en.vaultReloadTitle,
    ],
  ] as const) {
    const res = await page.goto(path);
    expect(res?.status()).toBe(200);
    expect(res?.request().redirectedFrom()?.url()).toContain("_secret_x");
    const where = new URL(page.url());
    expect(where.pathname + where.search).toBe(bare);
    expect(await page.evaluate(() => location.href)).not.toContain("secret");
    await expect(page.locator("h1")).toHaveText(title);
  }
});

test("/l/pay after a reload: its own state in English and French, nothing to pay with", async ({
  page,
}) => {
  const stripe: string[] = [];
  page.on("request", (r) => {
    if (r.url().includes("stripe.com") || r.url().includes("/l/api/")) stripe.push(r.url());
  });
  const csp = await watchCsp(page);
  const res = await page.goto("/l/pay");
  expect(res?.status()).toBe(200);
  const english = page.locator("[lang='en-CA']");
  const french = page.locator("[lang='fr-CA']");
  await expect(english.getByRole("heading", { level: 1 })).toHaveText(en.payReloadTitle);
  await expect(english.getByText(en.payReloadBody)).toBeVisible();
  await expect(french.getByRole("heading", { level: 2 })).toHaveText(fr.payReloadTitle);
  await expect(french.getByText(fr.payReloadBody)).toBeVisible();
  // Never the generic invalid link, and nothing that starts a payment.
  await expect(page.getByText(en.invalidTitle)).toHaveCount(0);
  await expect(page.locator("main button, main form, main input")).toHaveCount(0);
  await expectAccessible(page);
  await expectNoCspViolations(page, csp);
  expect(stripe).toEqual([]);
});

/** The screen's sketch: one, decorative, served from this origin and actually loaded. */
async function expectSketch(page: Page): Promise<void> {
  const art = page.locator("main img.sp-art");
  await expect(art).toHaveCount(1);
  await expect(art).toHaveAttribute("alt", "");
  await expect(art).toHaveAttribute("src", /^\/l\/sketches\/[a-z]+\.webp$/);
  await expect
    .poll(() => art.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0))
    .toBe(true);
}

test("while the link resolves: the page's shape in grey, sized, and no CSP violation", async ({
  page,
}) => {
  const csp = await watchCsp(page);
  let answer: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    answer = resolve;
  });
  await fakeServices(page, {
    [`${AUTH}/resolveLink`]: view("pin_approve", { amountCents: 4069 }),
    ...ONE_CARD,
    "order-booking-service/getStatus": { body: ORDER },
  });
  // Registered last, so it answers first: resolveLink waits until the test lets it go.
  await page.route("**/l/api/auth-security-service/resolveLink", async (route) => {
    await held;
    await route.fallback();
  });
  await page.goto(PAGE);
  await expect(page.getByRole("status").filter({ hasText: en.loading })).toBeAttached();
  const shapes = page.locator(".sp-sk");
  await expect(shapes.first()).toBeVisible();
  for (const shape of await shapes.all()) {
    const box = await shape.boundingBox();
    expect(box?.width ?? 0).toBeGreaterThan(0);
    expect(box?.height ?? 0).toBeGreaterThan(0);
  }
  answer();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(en.approveTitle);
  await expect(shapes).toHaveCount(0);
  await expectNoCspViolations(page, csp);
});

/**
 * Astryx installs some rules as an inline <style> (its layers' placement rules, D-192), which
 * style-src 'self' refuses. No component these pages use may add one: the approve page with its
 * card choice, the Vault and the tracking timeline mount the most Astryx pieces.
 */
test("Astryx adds no inline <style> element on a page, and the CSP refuses nothing", async ({
  page,
}) => {
  const csp = await watchCsp(page);
  await fakeServices(page, {
    [`${AUTH}/resolveLink`]: view("pin_approve", { amountCents: 4069 }),
    "wallet-payments-service/listCards": {
      body: {
        cards: [
          { cardId: VISA, brand: "visa", last4: "4242", isDefault: true },
          {
            cardId: "01936b2e-7c4a-7d3e-9f21-000000000002",
            brand: "mastercard",
            last4: "5100",
            isDefault: false,
          },
        ],
      },
    },
    "order-booking-service/getStatus": { body: ORDER },
  });
  await page.goto(PAGE);
  await page.getByRole("button", { name: en.approveChangeLabel }).click();
  await expect(page.getByRole("radio")).toHaveCount(2);
  await page.getByRole("button", { name: en.back }).click();
  await page.getByRole("button", { name: "Approve $40.69" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(en.approvePinTitle);
  // Next.js's own inline styles carry the page's nonce; Astryx's would carry none.
  expect(await page.locator("style:not([nonce])").count()).toBe(0);
  await expectNoCspViolations(page, csp);
});

test("no element of a page carries a style attribute from the server", async ({ request }) => {
  const html = await (await request.get(PAGE)).text();
  expect(html).not.toMatch(/<[a-z][^>]*\sstyle="/);
});

test("a long order keeps its main action in view, in the bar at the bottom", async ({ page }) => {
  await fakeServices(page, {
    [`${AUTH}/resolveLink`]: view("pin_approve", { amountCents: 4069 }),
    ...ONE_CARD,
    "order-booking-service/getStatus": {
      body: {
        ...ORDER,
        lines: Array.from({ length: 30 }, (_, i) => ({
          ...ORDER.lines[0],
          name: `Item ${String(i)}`,
          qty: 1,
        })),
      },
    },
  });
  await page.goto(PAGE);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(en.approveTitle);
  await expectSketch(page);
  // Order lines carry no image yet: no picture per line.
  await expect(page.locator(".sp-summary img")).toHaveCount(0);
  const button = page.getByRole("button", { name: "Approve $40.69" });
  const viewport = page.viewportSize();
  const box = await button.boundingBox();
  expect(box).not.toBeNull();
  expect((box?.y ?? 0) + (box?.height ?? 0)).toBeLessThanOrEqual(viewport?.height ?? 0);
});

// Tampered and topup links run against the real stack (e2e-real, D-126). Stand-ins: expired,
// used and invalid links, until a refusal comes back across the real suite's Workers
// (e2e-real/pages.spec.ts REFUSALS_HANG); and ACCOUNT_FROZEN, which resolveLink never answers (a
// freeze uses the link up), so it is reached only through a faked answer.
for (const [code, title] of [
  ["LINK_EXPIRED", en.expiredTitle],
  ["LINK_USED", en.usedTitle],
  ["LINK_INVALID", en.invalidTitle],
] as const) {
  test(`${code} shows its own state (stand-in)`, async ({ page }) => {
    const csp = await watchCsp(page);
    await fakeServices(page, { [`${AUTH}/resolveLink`]: err(code, 410) });
    await page.goto(PAGE);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(title);
    await expectSketch(page);
    await expectAccessible(page);
    await expectNoCspViolations(page, csp);
  });
}

test("ACCOUNT_FROZEN shows its own state (stand-in)", async ({ page }) => {
  const csp = await watchCsp(page);
  await fakeServices(page, { [`${AUTH}/resolveLink`]: err("ACCOUNT_FROZEN", 410) });
  await page.goto(PAGE);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(en.frozenTitle);
  await expectSketch(page);
  await expectAccessible(page);
  await expectNoCspViolations(page, csp);
});

test.describe("PIN approve", () => {
  test("summary and an explicit Approve, then a wrong PIN stays on the step, the right one approves", async ({
    page,
  }) => {
    const csp = await watchCsp(page);
    const gw = await fakeServices(page, {
      [`${AUTH}/resolveLink`]: view("pin_approve", { amountCents: 4069 }),
      ...ONE_CARD,
      "order-booking-service/getStatus": { body: ORDER },
      [`${AUTH}/verifyPin`]: (_b, n) => (n === 1 ? err("PIN_INCORRECT") : { body: { ok: true } }),
    });
    await page.goto(PAGE);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(en.approveTitle);
    await expect(page.getByText("Wiśniewska-Kowalczyk", { exact: false })).toBeVisible();
    // The summary comes first, with no PIN field: the Approve tap is the explicit YES (D4).
    await expect(page.getByLabel(en.pinLabel, { exact: true })).toHaveCount(0);
    await expectAccessible(page);
    await page.getByRole("button", { name: "Approve $40.69" }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(en.approvePinTitle);
    await expectSketch(page);
    await expectAccessible(page);

    const pin = page.getByLabel(en.pinLabel, { exact: true });
    await expect(pin).toHaveAttribute("type", "password");
    await expect(pin).toHaveAttribute("inputmode", "numeric");
    await expect(pin).toHaveAttribute("autocomplete", "off");
    const approve = page.getByRole("button", { name: "Confirm $40.69" });

    await pin.fill("2580");
    await approve.click();
    await expect(page.locator("main").getByText(en.pinIncorrect)).toBeVisible();
    // The PIN is cleared from the field and never mirrored into the page.
    await expect(pin).toHaveValue("");
    expect(await page.content()).not.toContain("2580");

    await pin.fill("4826");
    await approve.click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(en.approveDoneTitle);
    await expectAccessible(page);

    const pinCalls = gw.calls.filter((c) => c.path === `${AUTH}/verifyPin`);
    expect(pinCalls.map((c) => c.body)).toEqual([
      { pin: "2580", savedCardId: VISA },
      { pin: "4826", savedCardId: VISA },
    ]);
    for (const c of gw.calls) {
      expect(c.headers["x-link-token"]).toBe(TOKEN);
      expect(c.headers["x-turnstile-token"]).toMatch(/^ts-/);
      expect(c.url).not.toContain(TOKEN);
      expect(JSON.stringify(c.body)).not.toContain(TOKEN);
      expect(c.headers["cookie"]).toBeUndefined();
    }
    const stored = await page.evaluate(() => [
      localStorage.length,
      sessionStorage.length,
      document.cookie,
    ]);
    expect(stored).toEqual([0, 0, ""]);
    await expectNoCspViolations(page, csp);
  });

  test("a locked PIN shows the reset path, which texts a link", async ({ page }) => {
    const gw = await fakeServices(page, {
      [`${AUTH}/resolveLink`]: view("pin_approve", { pinState: "locked" }),
      ...ONE_CARD,
      [`${AUTH}/startPinReset`]: { body: { expiresAt: "2026-12-04T23:00:00Z" } },
    });
    await page.goto(PAGE);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(en.lockedTitle);
    await expectAccessible(page);
    await page.getByRole("button", { name: en.lockedAction }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(en.resetSentTitle);
    expect(gw.calls.some((c) => c.path === "order-booking-service/getStatus")).toBe(false);
  });

  test("forgot PIN leads to one reset screen, then one sent screen", async ({ page }) => {
    await fakeServices(page, {
      [`${AUTH}/resolveLink`]: view("pin_approve", { amountCents: 4069 }),
      ...ONE_CARD,
      "order-booking-service/getStatus": { body: ORDER },
      [`${AUTH}/startPinReset`]: { body: { expiresAt: "2026-12-04T23:00:00Z" } },
    });
    await page.goto(PAGE);
    await page.getByRole("button", { name: "Approve $40.69" }).click();
    await page.getByRole("button", { name: en.forgotPin }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(en.resetTitle);
    await page.getByRole("button", { name: en.lockedAction }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(en.resetSentTitle);
    await expectAccessible(page);
  });

  test("a PIN locked on this try turns the page into the locked state", async ({ page }) => {
    await fakeServices(page, {
      [`${AUTH}/resolveLink`]: view("pin_approve", { amountCents: 4069 }),
      ...ONE_CARD,
      "order-booking-service/getStatus": { body: ORDER },
      [`${AUTH}/verifyPin`]: err("PIN_LOCKED", 423),
    });
    await page.goto(PAGE);
    await page.getByRole("button", { name: "Approve $40.69" }).click();
    await page.getByLabel(en.pinLabel, { exact: true }).fill("1357");
    await page.getByRole("button", { name: /Confirm/ }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(en.lockedTitle);
  });

  test("the PIN can be entered and approved with the keyboard only", async ({ page }) => {
    await fakeServices(page, {
      [`${AUTH}/resolveLink`]: view("pin_approve", { amountCents: 4069 }),
      ...ONE_CARD,
      "order-booking-service/getStatus": { body: ORDER },
      [`${AUTH}/verifyPin`]: { body: { ok: true } },
    });
    await page.goto(PAGE);
    await page.getByRole("button", { name: "Approve $40.69" }).focus();
    await page.keyboard.press("Enter");
    await page.getByLabel(en.pinLabel, { exact: true }).focus();
    await page.keyboard.type("4826");
    await page.keyboard.press("Enter");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(en.approveDoneTitle);
  });

  for (const [name, linkAmount, order] of [
    ["a total that changed after the link was sent", 3999, ORDER],
    ["a link with no amount", undefined, ORDER],
    ["an order that no longer awaits payment", 4069, { ...ORDER, status: "CONFIRMED" }],
    ["an order with no totals", 4069, { ...ORDER, totals: undefined }],
  ] as const) {
    test(`refuses ${name}: no PIN is asked (golden rule 8)`, async ({ page }) => {
      const gw = await fakeServices(page, {
        [`${AUTH}/resolveLink`]: view("pin_approve", { amountCents: linkAmount }),
        ...ONE_CARD,
        "order-booking-service/getStatus": { body: order },
      });
      await page.goto(PAGE);
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(en.notApprovableTitle);
      await expect(page.getByLabel(en.pinLabel, { exact: true })).toHaveCount(0);
      await expect(page.getByRole("button", { name: /Approve/ })).toHaveCount(0);
      await expectAccessible(page);
      expect(gw.calls.some((c) => c.path === `${AUTH}/verifyPin`)).toBe(false);
    });
  }

  test("a PIN that needs the texted code first asks for a reverify code, then approves", async ({
    page,
  }) => {
    const gw = await fakeServices(page, {
      [`${AUTH}/resolveLink`]: view("pin_approve", { amountCents: 4069 }),
      ...ONE_CARD,
      "order-booking-service/getStatus": { body: ORDER },
      [`${AUTH}/verifyPin`]: (_b, n) =>
        n === 1 ? err("OTP_REQUIRED", 403) : { body: { ok: true } },
      [`${AUTH}/startOtp`]: CHALLENGE,
      [`${AUTH}/verifyOtp`]: { body: { verified: true } },
    });
    await page.goto(PAGE);
    await page.getByRole("button", { name: "Approve $40.69" }).click();
    await page.getByLabel(en.pinLabel, { exact: true }).fill("4826");
    await page.getByRole("button", { name: "Confirm $40.69" }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(en.otpTitle);
    await expectAccessible(page);
    await page.getByRole("button", { name: en.otpSend }).click();
    await page.getByLabel(en.otpLabel).fill("123456");
    await page.getByRole("button", { name: en.otpVerify }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(en.approveDoneTitle);
    const start = gw.calls.find((c) => c.path === `${AUTH}/startOtp`);
    expect((start?.body as { purpose: string }).purpose).toBe("reverify");
    expect(gw.calls.filter((c) => c.path === `${AUTH}/verifyPin`)).toHaveLength(2);
  });

  test("after the texted code, a dropped PIN answer is not sent again either (D-156 item 9)", async ({
    page,
  }) => {
    const gw = await fakeServices(page, {
      [`${AUTH}/resolveLink`]: view("pin_approve", { amountCents: 4069 }),
      ...ONE_CARD,
      "order-booking-service/getStatus": { body: ORDER },
      [`${AUTH}/verifyPin`]: (_b, n) =>
        n === 1 ? err("OTP_REQUIRED", 403) : n === 2 ? DROPPED : { body: { ok: true } },
      [`${AUTH}/startOtp`]: CHALLENGE,
      [`${AUTH}/verifyOtp`]: { body: { verified: true } },
    });
    await page.goto(PAGE);
    await page.getByRole("button", { name: "Approve $40.69" }).click();
    const pin = page.getByLabel(en.pinLabel, { exact: true });
    await pin.fill("4826");
    await page.getByRole("button", { name: "Confirm $40.69" }).click();
    await page.getByRole("button", { name: en.otpSend }).click();
    await page.getByLabel(en.otpLabel).fill("123456");
    await page.getByRole("button", { name: en.otpVerify }).click();
    // The PIN call run again after the code lost its answer: the step asks for the PIN, and no
    // "Try again" holds it.
    await expect(page.locator("main").getByText(en.pinResend)).toBeVisible();
    await expect(page.getByRole("heading", { level: 1, name: en.retryTitle })).toHaveCount(0);
    expect(gw.calls.filter((c) => c.path === `${AUTH}/verifyPin`)).toHaveLength(2);
    await pin.fill("4826");
    await page.getByRole("button", { name: "Confirm $40.69" }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(en.approveDoneTitle);
    expect(gw.calls.filter((c) => c.path === `${AUTH}/verifyPin`)).toHaveLength(3);
  });

  test("a dropped PIN answer is not sent again: the PIN step asks for it again", async ({
    page,
  }) => {
    const gw = await fakeServices(page, {
      [`${AUTH}/resolveLink`]: view("pin_approve", { amountCents: 4069 }),
      ...ONE_CARD,
      "order-booking-service/getStatus": { body: ORDER },
      [`${AUTH}/verifyPin`]: (_b, n) => (n === 1 ? DROPPED : { body: { ok: true } }),
    });
    await page.goto(PAGE);
    await page.getByRole("button", { name: "Approve $40.69" }).click();
    const pin = page.getByLabel(en.pinLabel, { exact: true });
    await pin.fill("4826");
    await page.getByRole("button", { name: "Confirm $40.69" }).click();
    await expect(page.locator("main").getByText(en.pinResend)).toBeVisible();
    await expect(pin).toHaveValue("");
    await expectAccessible(page);
    expect(gw.calls.filter((c) => c.path === `${AUTH}/verifyPin`)).toHaveLength(1);
    await pin.fill("4826");
    await page.getByRole("button", { name: "Confirm $40.69" }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(en.approveDoneTitle);
    expect(gw.calls.filter((c) => c.path === `${AUTH}/verifyPin`)).toHaveLength(2);
  });

  test("a dropped answer keeps the step: Try again sends the same call", async ({ page }) => {
    const gw = await fakeServices(page, {
      [`${AUTH}/resolveLink`]: view("pin_approve", { amountCents: 4069 }),
      ...ONE_CARD,
      "order-booking-service/getStatus": (_b, n) => (n === 1 ? DROPPED : { body: ORDER }),
    });
    await page.goto(PAGE);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(en.retryTitle);
    await expectAccessible(page);
    await page.getByRole("button", { name: en.tryAgain }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(en.approveTitle);
    expect(gw.calls.filter((c) => c.path === "order-booking-service/getStatus")).toHaveLength(2);
  });
});

test.describe("pay link", () => {
  test("shows the summary first, then leaves only for Stripe's checkout", async ({ page }) => {
    const csp = await watchCsp(page);
    await page.route("https://checkout.stripe.com/**", (r) =>
      r.fulfill({ contentType: "text/html", body: "<title>stripe</title>" }),
    );
    await fakeServices(page, {
      [`${AUTH}/resolveLink`]: view("pay_link"),
      "order-booking-service/getStatus": { body: ORDER },
      "wallet-payments-service/getCheckoutUrl": {
        body: { url: "https://checkout.stripe.com/c/pay/cs_test_e2e" },
      },
    });
    await page.goto(PAGE);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(en.payTitle);
    await expectAccessible(page);
    await expectNoCspViolations(page, csp);
    await page.getByRole("button", { name: "Pay $40.69" }).click();
    await page.waitForURL("https://checkout.stripe.com/c/pay/cs_test_e2e");
  });

  test("a dropped checkout call is tried again with the same idempotency key", async ({ page }) => {
    await page.route("https://checkout.stripe.com/**", (r) =>
      r.fulfill({ contentType: "text/html", body: "<title>stripe</title>" }),
    );
    const gw = await fakeServices(page, {
      [`${AUTH}/resolveLink`]: view("pay_link"),
      "order-booking-service/getStatus": { body: ORDER },
      "wallet-payments-service/getCheckoutUrl": (_b, n) =>
        n === 1 ? DROPPED : { body: { url: "https://checkout.stripe.com/c/pay/cs_test_e2e" } },
    });
    await page.goto(PAGE);
    await page.getByRole("button", { name: "Pay $40.69" }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(en.retryTitle);
    await page.getByRole("button", { name: en.tryAgain }).click();
    await page.waitForURL("https://checkout.stripe.com/c/pay/cs_test_e2e");
    const keys = gw.calls
      .filter((c) => c.path === "wallet-payments-service/getCheckoutUrl")
      .map((c) => (c.body as { idempotencyKey: string }).idempotencyKey);
    expect(keys).toHaveLength(2);
    expect(keys[1]).toBe(keys[0]);
  });

  test("refuses a pay link whose order total differs from the link's amount", async ({ page }) => {
    const gw = await fakeServices(page, {
      [`${AUTH}/resolveLink`]: view("pay_link", { amountCents: 3999 }),
      "order-booking-service/getStatus": { body: ORDER },
    });
    await page.goto(PAGE);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(en.notApprovableTitle);
    expect(gw.calls.some((c) => c.path.endsWith("getCheckoutUrl"))).toBe(false);
  });

  test("falls back to Checkout only on NOT_FOUND, with a fresh Turnstile token (D-152)", async ({
    page,
  }) => {
    await page.route("https://checkout.stripe.com/**", (r) =>
      r.fulfill({ contentType: "text/html", body: "<title>stripe</title>" }),
    );
    const gw = await fakeServices(page, {
      [`${AUTH}/resolveLink`]: view("pay_link"),
      "order-booking-service/getStatus": { body: ORDER },
      "wallet-payments-service/getPaymentSession": err("NOT_FOUND", 404),
      "wallet-payments-service/getCheckoutUrl": {
        body: { url: "https://checkout.stripe.com/c/pay/cs_test_e2e" },
      },
    });
    await page.goto(PAGE);
    await page.getByRole("button", { name: "Pay $40.69" }).click();
    await page.waitForURL("https://checkout.stripe.com/c/pay/cs_test_e2e");
    const pay = gw.calls.filter((c) => c.path.startsWith("wallet-payments-service/"));
    expect(pay.map((c) => c.path)).toEqual([
      "wallet-payments-service/getPaymentSession",
      "wallet-payments-service/getCheckoutUrl",
    ]);
    const [first, second] = pay.map((c) => c.headers["x-turnstile-token"]);
    expect(first).toBeTruthy();
    expect(second).not.toBe(first);
  });

  for (const [code, title] of [
    ["LINK_INVALID", en.invalidTitle],
    ["LINK_EXPIRED", en.expiredTitle],
    // CONFLICT is not taken as "paid": the page asks the order's status, as after an authorisation.
    ["CONFLICT", en.payConfirmingTitle],
  ] as const) {
    test(`${code} from the payment session shows its state and never opens Checkout`, async ({
      page,
    }) => {
      const csp = await watchCsp(page);
      const gw = await fakeServices(page, {
        [`${AUTH}/resolveLink`]: view("pay_link"),
        "order-booking-service/getStatus": { body: ORDER },
        "wallet-payments-service/getPaymentSession": err(code, code === "CONFLICT" ? 409 : 400),
      });
      await page.goto(PAGE);
      await page.getByRole("button", { name: "Pay $40.69" }).click();
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(title);
      expect(gw.calls.some((c) => c.path.endsWith("getCheckoutUrl"))).toBe(false);
      await expectAccessible(page);
      await expectNoCspViolations(page, csp);
    });
  }

  test("after CONFLICT, an order back at its summary is shown as closed, never as paid", async ({
    page,
  }) => {
    await fakeServices(page, {
      [`${AUTH}/resolveLink`]: view("pay_link"),
      "order-booking-service/getStatus": (_body, n) => ({
        body: n === 1 ? ORDER : { ...ORDER, status: "SUMMARY_SHOWN" },
      }),
      "wallet-payments-service/getPaymentSession": err("CONFLICT", 409),
    });
    await page.goto(PAGE);
    await page.getByRole("button", { name: "Pay $40.69" }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(en.payEndedTitle, {
      timeout: 15_000,
    });
  });

  test("after CONFLICT, a status the page cannot read never says the card was approved", async ({
    page,
  }) => {
    await fakeServices(page, {
      [`${AUTH}/resolveLink`]: view("pay_link"),
      "order-booking-service/getStatus": (_body, n) =>
        n === 1 ? { body: ORDER } : err("LINK_EXPIRED", 410),
      "wallet-payments-service/getPaymentSession": err("CONFLICT", 409),
    });
    await page.goto(PAGE);
    await page.getByRole("button", { name: "Pay $40.69" }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(en.payUncheckedTitle, {
      timeout: 15_000,
    });
    await expect(page.getByText(en.payPendingBody)).toHaveCount(0);
    await expectAccessible(page);
  });

  test("a session for another amount than the total shown is refused (golden rule 8)", async ({
    page,
  }) => {
    const stripe: string[] = [];
    page.on("request", (r) => {
      if (r.url().includes("stripe.com")) stripe.push(r.url());
    });
    await fakeServices(page, {
      [`${AUTH}/resolveLink`]: view("pay_link"),
      "order-booking-service/getStatus": { body: ORDER },
      "wallet-payments-service/getPaymentSession": {
        body: {
          clientSecret: "pi_e2e_secret_e2e",
          amountCents: 4070,
          expiresAt: "2026-12-05T23:00:00Z",
        },
      },
    });
    await page.goto(PAGE);
    await page.getByRole("button", { name: "Pay $40.69" }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(en.notApprovableTitle);
    expect(stripe).toEqual([]);
  });

  test("refuses to send the browser anywhere but Stripe", async ({ page }) => {
    await fakeServices(page, {
      [`${AUTH}/resolveLink`]: view("pay_link"),
      "order-booking-service/getStatus": { body: ORDER },
      "wallet-payments-service/getCheckoutUrl": { body: { url: "https://evil.example/pay" } },
    });
    await page.goto(PAGE);
    await page.getByRole("button", { name: /Pay/ }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(en.retryTitle);
    expect(page.url()).toContain(PAGE);
  });
});

test("Stripe.js loads on no page but the pay flow's card form (D-152)", async ({ page }) => {
  const stripe: string[] = [];
  page.on("request", (r) => {
    if (/(^|\.)stripe\.com$/.test(new URL(r.url()).hostname)) stripe.push(r.url());
  });
  const pages: [string, Routes][] = [
    ["pin_approve", { "order-booking-service/getStatus": { body: ORDER }, ...ONE_CARD }],
    // The Vault before "Add a card": its PIN step only.
    ["vault", {}],
    ["track", { "order-booking-service/getStatus": { body: ORDER } }],
    ["setup", { [`${AUTH}/startOtp`]: CHALLENGE }],
    ["not_me", {}],
    // The pay page itself, before the tap to pay: the summary only.
    ["pay_link", { "order-booking-service/getStatus": { body: ORDER } }],
  ];
  for (const [purpose, routes] of pages) {
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await fakeServices(page, { [`${AUTH}/resolveLink`]: view(purpose), ...routes });
    await page.goto(PAGE);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await page.waitForLoadState("networkidle");
  }
  expect(stripe).toEqual([]);
  expect(await page.evaluate(() => "Stripe" in window)).toBe(false);
});

test("track never shows a pickup code, whatever arrives", async ({ page }) => {
  const csp = await watchCsp(page);
  await fakeServices(page, {
    [`${AUTH}/resolveLink`]: view("track"),
    "order-booking-service/getStatus": {
      body: {
        ...ORDER,
        fulfilment: "pickup",
        status: "READY_FOR_PICKUP",
        timeline: [...ORDER.timeline, { status: "READY_FOR_PICKUP", at: "2026-12-04T15:40:00Z" }],
        pickupCode: "K7Q2",
      },
    },
  });
  await page.goto(PAGE);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Order D4821");
  await expectSketch(page);
  expect(await page.content()).not.toContain("K7Q2");
  await expectAccessible(page);
  await expectNoCspViolations(page, csp);
});

const UBER = "https://direct-order.uber.com/orders/e2e-1";

/** An order the courier picked up, with its tracking page at `url`. */
function inTransit(url: string) {
  return {
    ...ORDER,
    status: "PICKED_UP",
    timeline: [
      { status: "CONFIRMED", at: "2026-12-04T15:01:00Z" },
      { status: "COURIER_ASSIGNED", at: "2026-12-04T15:30:00Z" },
      { status: "PICKED_UP", at: "2026-12-04T15:45:00Z" },
    ],
    courierTrackingUrl: url,
  };
}

test("track forwards to the courier's listed page while it has the order, sending no referrer (D-153)", async ({
  page,
}) => {
  const courier: { referer: string | undefined }[] = [];
  await page.route("https://direct-order.uber.com/**", (route) => {
    courier.push({ referer: route.request().headers()["referer"] });
    return route.fulfill({ contentType: "text/html", body: "<title>Courier</title><p>map</p>" });
  });
  await fakeServices(page, {
    [`${AUTH}/resolveLink`]: view("track"),
    "order-booking-service/getStatus": { body: inTransit(UBER) },
  });
  // A page before ours stands for where the person came from (counting history entries differs by
  // browser: Firefox keeps no entry for Playwright's first blank page).
  await page.goto("/l/paid");
  await page.goto(PAGE);
  await page.waitForURL(UBER);
  expect(courier).toEqual([{ referer: undefined }]);
  // location.replace: our page is not kept, so Back from the courier's page skips it (with assign,
  // Back would land on our page, which forwards again).
  await page.goBack();
  expect(new URL(page.url()).pathname).toBe("/l/paid");
});

test("track never forwards to, or links, a courier host that is not listed", async ({ page }) => {
  const elsewhere: string[] = [];
  await page.route("https://evil.example/**", (route) => {
    elsewhere.push(route.request().url());
    return route.fulfill({ contentType: "text/html", body: "<p>x</p>" });
  });
  const csp = await watchCsp(page);
  await fakeServices(page, {
    [`${AUTH}/resolveLink`]: view("track"),
    "order-booking-service/getStatus": { body: inTransit("https://evil.example/track") },
  });
  await page.goto(PAGE);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Order D4821");
  await page.waitForLoadState("networkidle");
  expect(new URL(page.url()).pathname).toBe(new URL(PAGE, "http://x").pathname);
  await expect(page.getByRole("link", { name: en.trackCourier })).toHaveCount(0);
  expect(elsewhere).toEqual([]);
  await expectAccessible(page);
  await expectNoCspViolations(page, csp);
});

test("track shows our page and the courier link before a courier is on its way", async ({
  page,
}) => {
  await fakeServices(page, {
    [`${AUTH}/resolveLink`]: view("track"),
    "order-booking-service/getStatus": {
      body: {
        ...inTransit(UBER),
        status: "READY",
        timeline: [
          { status: "CONFIRMED", at: "2026-12-04T15:01:00Z" },
          { status: "READY", at: "2026-12-04T15:20:00Z" },
        ],
      },
    },
  });
  await page.goto(PAGE);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Order D4821");
  await expect(page.getByRole("link", { name: en.trackCourier })).toHaveAttribute("href", UBER);
});

test("track titles a booking as a booking, in English and French", async ({ page }) => {
  const booking = {
    ...ORDER,
    refType: "booking",
    ref: "B2210",
    status: "ON_THE_WAY",
    fulfilment: undefined,
    timeline: [
      { status: "BOOKED", at: "2026-12-04T15:01:00Z" },
      { status: "ON_THE_WAY", at: "2026-12-04T15:30:00Z" },
    ],
  };
  for (const [locale, title] of [
    ["en", "Booking B2210"],
    ["fr", "Réservation B2210"],
  ] as const) {
    await fakeServices(page, {
      [`${AUTH}/resolveLink`]: view("track", { locale }),
      "order-booking-service/getStatus": { body: booking },
    });
    await page.goto(PAGE);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(title);
    await expectAccessible(page);
  }
});

test("setup: code, agreements, PIN twice, offers skipped, done (D-079)", async ({ page }) => {
  const csp = await watchCsp(page);
  const gw = await fakeServices(page, {
    [`${AUTH}/resolveLink`]: view("setup", { pinState: "not_set", firstName: "Amélie" }),
    [`${AUTH}/startOtp`]: {
      body: {
        challengeId: "01936b2e-7c4a-7d3e-9f21-5a6b7c8d9e0f",
        expiresAt: "2026-12-04T23:00:00Z",
      },
    },
    [`${AUTH}/verifyOtp`]: (_b, n) => (n === 1 ? err("OTP_INCORRECT") : { body: { ok: true } }),
    "user-service/recordConsent": { body: { ok: true } },
    [`${AUTH}/setPin`]: (_b, n) =>
      n === 1 ? err("PIN_WEAK") : { body: { ok: true, registrationTicket: "t".repeat(43) } },
  });
  await page.goto(PAGE);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(en.otpTitle);
  await expectAccessible(page);
  await page.getByRole("button", { name: en.otpSend }).click();
  const code = page.getByLabel(en.otpLabel);
  await expect(code).toHaveAttribute("autocomplete", "one-time-code");
  await code.fill("111111");
  await page.getByRole("button", { name: en.otpVerify }).click();
  await expect(page.locator("main").getByText(en.otpIncorrect)).toBeVisible();
  await code.fill("123456");
  await page.getByRole("button", { name: en.otpVerify }).click();

  await expect(page.getByRole("heading", { level: 1 })).toHaveText(en.consentTitle);
  await expectAccessible(page);
  await page.getByRole("button", { name: en.continue }).click();
  // Astryx's FieldStatus (D-192): shown in the form, and said through Astryx's live region.
  await expect(page.locator("main .astryx-field-status")).toHaveText(en.consentRequired);
  await expect(
    page.locator("[data-astryx-live-region]").filter({ hasText: en.consentRequired }).first(),
  ).toBeAttached();
  expect(gw.calls.some((c) => c.path === "user-service/recordConsent")).toBe(false);
  await page.getByText(en.consentTerms).click();
  await page.getByText(en.consentPrivacy).click();
  await page.getByRole("button", { name: en.continue }).click();

  await expect(page.getByRole("heading", { level: 1 })).toHaveText(en.pinNewTitle);
  await expectAccessible(page);
  await page.getByLabel(en.pinLabel, { exact: true }).fill("1234");
  await page.getByLabel(en.pinConfirmLabel).fill("1234");
  await page.getByRole("button", { name: en.pinSave }).click();
  await expect(page.locator("main").getByText(en.pinWeak)).toBeVisible();
  await page.getByLabel(en.pinLabel, { exact: true }).fill("4826");
  await page.getByLabel(en.pinConfirmLabel).fill("4862");
  await page.getByRole("button", { name: en.pinSave }).click();
  await expect(page.locator("main").getByText(en.pinMismatch)).toBeVisible();
  await page.getByLabel(en.pinLabel, { exact: true }).fill("4826");
  await page.getByLabel(en.pinConfirmLabel).fill("4826");
  await page.getByRole("button", { name: en.pinSave }).click();

  // No passkey options (none offered by this fake, or a browser without passkeys): no offer.
  const heading = page.getByRole("heading", { level: 1 });
  await expect(heading).toHaveText(en.emailTitle);
  await expectAccessible(page);
  await page.getByRole("button", { name: en.emailSkip }).click();
  await expect(heading).toHaveText(en.setupDoneTitle);

  const consents = gw.calls.filter((c) => c.path === "user-service/recordConsent");
  expect(consents.map((c) => (c.body as { kind: string; granted: boolean }).kind)).toEqual([
    "terms",
    "privacy",
    "marketing_casl",
  ]);
  // The marketing choice starts unticked and stays so (CASL).
  expect((consents[2]?.body as { granted: boolean }).granted).toBe(false);
  expect(await page.content()).not.toContain("4826");
  await expectNoCspViolations(page, csp);
});

// Not me runs against the real stack (e2e-real/pages.spec.ts, D-126).

test.describe("French", () => {
  test.use({ locale: "fr-CA" });

  test("the link's locale sets the page, with French amounts", async ({ page }) => {
    const csp = await watchCsp(page);
    await fakeServices(page, {
      [`${AUTH}/resolveLink`]: view("pin_approve", { locale: "fr", amountCents: 4069 }),
      ...ONE_CARD,
      "order-booking-service/getStatus": { body: ORDER },
    });
    await page.goto(PAGE);
    await expect(page.locator("html")).toHaveAttribute("lang", "fr-CA");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(fr.approveTitle);
    await expect(page.getByRole("button", { name: /40,69\s\$/ })).toBeVisible();
    await expectAccessible(page);
    await expectNoCspViolations(page, csp);
  });
  // The language switch runs against the real stack (e2e-real, D-126); the French browser's
  // states stay here until a refusal comes back across it (REFUSALS_HANG).
  test("a French browser sees French states before the link answers (stand-in)", async ({
    page,
  }) => {
    await fakeServices(page, { [`${AUTH}/resolveLink`]: err("LINK_EXPIRED", 410) });
    await page.goto(PAGE);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(fr.expiredTitle);
    await expectAccessible(page);
  });
});

/** Sends the texted code and enters it (every page that starts with the code). */
async function passCode(page: Page): Promise<void> {
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(en.otpTitle);
  await page.getByRole("button", { name: en.otpSend }).click();
  await page.getByLabel(en.otpLabel).fill("123456");
  await page.getByRole("button", { name: en.otpVerify }).click();
}

const CODE_ROUTES = {
  [`${AUTH}/startOtp`]: CHALLENGE,
  [`${AUTH}/verifyOtp`]: { body: { verified: true } },
};

const purposeSent = (calls: { path: string; body: unknown }[]) =>
  (calls.find((c) => c.path === `${AUTH}/startOtp`)?.body as { purpose?: string }).purpose;

test.describe("setup resumed with the existing PIN (D-147)", () => {
  const routes = {
    [`${AUTH}/resolveLink`]: view("setup", { pinState: "ok" }),
    ...CODE_ROUTES,
    "user-service/recordConsent": { body: { ok: true } },
  };
  const agree = async (page: Page) => {
    await passCode(page);
    await page.getByText(en.consentTerms).click();
    await page.getByText(en.consentPrivacy).click();
    await page.getByRole("button", { name: en.continue }).click();
  };

  test("asks for the PIN once (one field), a wrong one says so, the right one goes on", async ({
    page,
  }) => {
    const gw = await fakeServices(page, {
      ...routes,
      [`${AUTH}/setPin`]: (_b, n) => (n === 1 ? err("PIN_INCORRECT") : { body: { ok: true } }),
    });
    await page.goto(PAGE);
    await agree(page);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(en.pinExistingTitle);
    await expect(page.getByLabel(en.pinConfirmLabel)).toHaveCount(0);
    await expectAccessible(page);
    await page.getByLabel(en.pinLabel, { exact: true }).fill("4826");
    await page.getByRole("button", { name: en.continue }).click();
    await expect(page.locator("main").getByText(en.pinIncorrect)).toBeVisible();
    await page.getByLabel(en.pinLabel, { exact: true }).fill("4862");
    await page.getByRole("button", { name: en.continue }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(en.setupDoneTitle);
    const bodies = gw.calls
      .filter((c) => c.path === `${AUTH}/setPin`)
      .map((c) => c.body as { pin: string; pinConfirm: string });
    expect(bodies.map((b) => [b.pin, b.pinConfirm])).toEqual([
      ["4826", "4826"],
      ["4862", "4862"],
    ]);
  });

  test("a PIN locked on this try shows the lock screen", async ({ page }) => {
    await fakeServices(page, { ...routes, [`${AUTH}/setPin`]: err("PIN_LOCKED", 423) });
    await page.goto(PAGE);
    await agree(page);
    await page.getByLabel(en.pinLabel, { exact: true }).fill("4826");
    await page.getByRole("button", { name: en.continue }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(en.lockedTitle);
  });
});

test.describe("setup, the rest", () => {
  const routes = {
    [`${AUTH}/resolveLink`]: view("setup", { pinState: "not_set" }),
    ...CODE_ROUTES,
    "user-service/recordConsent": { body: { ok: true } },
  };

  test("a dropped PIN call is never sent again by itself: the PIN step asks for it again, never back to the code", async ({
    page,
  }) => {
    const gw = await fakeServices(page, {
      ...routes,
      [`${AUTH}/setPin`]: (_b, n) => (n === 1 ? DROPPED : { body: { ok: true } }),
    });
    await page.goto(PAGE);
    await passCode(page);
    await page.getByText(en.consentTerms).click();
    await page.getByText(en.consentPrivacy).click();
    await page.getByRole("button", { name: en.continue }).click();
    await page.getByLabel(en.pinLabel, { exact: true }).fill("4826");
    await page.getByLabel(en.pinConfirmLabel).fill("4826");
    await page.getByRole("button", { name: en.pinSave }).click();
    // No "Try again" holding the PIN: the step stays, empty, and says to enter it again.
    await expect(page.locator("main").getByText(en.pinResend)).toBeVisible();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(en.pinNewTitle);
    await expect(page.getByLabel(en.pinLabel, { exact: true })).toHaveValue("");
    expect(gw.calls.filter((c) => c.path === `${AUTH}/setPin`)).toHaveLength(1);
    await page.getByLabel(en.pinLabel, { exact: true }).fill("4826");
    await page.getByLabel(en.pinConfirmLabel).fill("4826");
    await page.getByRole("button", { name: en.pinSave }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(en.setupDoneTitle);
    expect(gw.calls.filter((c) => c.path === `${AUTH}/setPin`)).toHaveLength(2);
    expect(gw.calls.filter((c) => c.path === `${AUTH}/startOtp`)).toHaveLength(1);
    expect(purposeSent(gw.calls)).toBe("setup");
  });

  test("an email the service refuses as invalid stays on the step; a refused one says so", async ({
    page,
  }) => {
    await fakeServices(page, {
      ...routes,
      [`${AUTH}/setPin`]: { body: { ok: true, registrationTicket: "t".repeat(43) } },
      [`${AUTH}/addEmail`]: (_b, n) => (n === 1 ? err("VALIDATION_FAILED") : err("FORBIDDEN", 403)),
    });
    await page.goto(PAGE);
    await passCode(page);
    await page.getByText(en.consentTerms).click();
    await page.getByText(en.consentPrivacy).click();
    await page.getByRole("button", { name: en.continue }).click();
    await page.getByLabel(en.pinLabel, { exact: true }).fill("4826");
    await page.getByLabel(en.pinConfirmLabel).fill("4826");
    await page.getByRole("button", { name: en.pinSave }).click();
    const heading = page.getByRole("heading", { level: 1 });
    await expect(heading).toHaveText(en.emailTitle);
    const email = page.getByRole("textbox", { name: en.emailLabel });
    await email.fill("amelie@exmaple");
    await page.getByRole("button", { name: en.emailAdd }).click();
    await expect(page.getByRole("alert").filter({ hasText: en.emailInvalid })).toBeVisible();
    await expect(heading).toHaveText(en.emailTitle);
    await expectAccessible(page);
    await email.fill("amelie@example.com");
    await page.getByRole("button", { name: en.emailAdd }).click();
    await expect(page.getByText(en.emailNotAdded)).toBeVisible();
    await page.getByRole("button", { name: en.continue }).click();
    await expect(heading).toHaveText(en.setupDoneTitle);
  });
});

test.describe("factor page (D-079)", () => {
  test("the code is a reverify code; then the PIN; adding an email waits 72 hours", async ({
    page,
  }) => {
    const csp = await watchCsp(page);
    const gw = await fakeServices(page, {
      [`${AUTH}/resolveLink`]: view("factor"),
      ...CODE_ROUTES,
      [`${AUTH}/startEmailCode`]: { body: { expiresAt: "2026-12-04T23:00:00Z" } },
      [`${AUTH}/startFactorAdd`]: {
        body: { registrationTicket: "t".repeat(43), registrationExpiresAt: "2026-12-04T23:00:00Z" },
      },
      [`${AUTH}/addEmail`]: { body: { ok: true } },
    });
    await page.goto(PAGE);
    await passCode(page);
    expect(purposeSent(gw.calls)).toBe("reverify");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(en.factorTitle);
    await expectAccessible(page);
    await page.getByRole("button", { name: en.factorAddEmail }).click();
    // No counting factor yet: "I have neither" goes straight to the PIN.
    await page.getByRole("button", { name: en.resetNeither }).click();
    await page.getByLabel(en.pinLabel, { exact: true }).fill("4826");
    await page.getByRole("button", { name: en.continue }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(en.emailTitle);
    await page.getByRole("textbox", { name: en.emailLabel }).fill("amelie@example.com");
    await page.getByRole("button", { name: en.emailAdd }).click();
    await page.getByRole("button", { name: en.continue }).click();
    await expect(page.getByText(en.factorWait)).toBeVisible();
    // The ticket, not the link, carries the email call.
    const add = gw.calls.find((c) => c.path === `${AUTH}/addEmail`);
    expect(add?.headers["x-link-token"]).toBe("t".repeat(43));
    await expectNoCspViolations(page, csp);
  });

  test("an email the service refuses never says it counts after 72 hours", async ({ page }) => {
    await fakeServices(page, {
      [`${AUTH}/resolveLink`]: view("factor"),
      ...CODE_ROUTES,
      [`${AUTH}/startFactorAdd`]: {
        body: { registrationTicket: "t".repeat(43), registrationExpiresAt: "2026-12-04T23:00:00Z" },
      },
      [`${AUTH}/addEmail`]: err("FORBIDDEN", 403),
    });
    await page.goto(PAGE);
    await passCode(page);
    await page.getByRole("button", { name: en.factorAddEmail }).click();
    await page.getByRole("button", { name: en.resetNeither }).click();
    await page.getByLabel(en.pinLabel, { exact: true }).fill("4826");
    await page.getByRole("button", { name: en.continue }).click();
    await page.getByRole("textbox", { name: en.emailLabel }).fill("amelie@example.com");
    await page.getByRole("button", { name: en.emailAdd }).click();
    await page.getByRole("button", { name: en.continue }).click();
    await expect(page.getByText(en.factorRefused)).toBeVisible();
    await expect(page.getByText(en.factorWait)).toHaveCount(0);
  });
});

test.describe("PIN reset (D-076)", () => {
  test("with an emailed code: new PIN twice, then the 24-hour notice", async ({ page }) => {
    const gw = await fakeServices(page, {
      [`${AUTH}/resolveLink`]: view("pin_reset"),
      [`${AUTH}/startEmailCode`]: { body: { expiresAt: "2026-12-04T23:00:00Z" } },
      [`${AUTH}/finishEmailCode`]: {
        body: { emailPass: "p".repeat(43), expiresAt: "2026-12-04T23:00:00Z" },
      },
      [`${AUTH}/setPin`]: { body: { ok: true } },
    });
    await page.goto(PAGE);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(en.resetTitle);
    await expectAccessible(page);
    await page.getByRole("button", { name: en.resetUseEmail }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(en.emailCodeTitle);
    await page.getByLabel(en.emailCodeLabel).fill("654321");
    await page.getByRole("button", { name: en.continue }).click();
    await page.getByLabel(en.pinLabel, { exact: true }).fill("4826");
    await page.getByLabel(en.pinConfirmLabel).fill("4826");
    await page.getByRole("button", { name: en.pinSave }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(en.resetDoneTitle);
    await expect(page.getByText(en.resetDoneBody)).toBeVisible();
    await expectAccessible(page);
    const set = gw.calls.find((c) => c.path === `${AUTH}/setPin`);
    expect(set?.body).toEqual({ pin: "4826", pinConfirm: "4826", emailPass: "p".repeat(43) });
  });

  test("a rate-limited new PIN says to wait; Try again asks for it in the emptied, focused first field", async ({
    page,
  }) => {
    const gw = await fakeServices(page, {
      [`${AUTH}/resolveLink`]: view("pin_reset"),
      [`${AUTH}/startEmailCode`]: { body: { expiresAt: "2026-12-04T23:00:00Z" } },
      [`${AUTH}/finishEmailCode`]: {
        body: { emailPass: "p".repeat(43), expiresAt: "2026-12-04T23:00:00Z" },
      },
      [`${AUTH}/setPin`]: (_b, n) => (n === 1 ? err("RATE_LIMITED", 429) : { body: { ok: true } }),
    });
    await page.goto(PAGE);
    await page.getByRole("button", { name: en.resetUseEmail }).click();
    await page.getByLabel(en.emailCodeLabel).fill("654321");
    await page.getByRole("button", { name: en.continue }).click();
    const first = page.getByLabel(en.pinLabel, { exact: true });
    await first.fill("4826");
    await page.getByLabel(en.pinConfirmLabel).fill("4826");
    await page.getByRole("button", { name: en.pinSave }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(en.slowDownTitle);
    await page.getByRole("button", { name: en.tryAgain }).click();
    await expect(page.locator("main").getByText(en.pinResend)).toBeVisible();
    await expect(first).toBeFocused();
    // The focused field says why it is empty.
    await expect(first).toHaveAccessibleDescription(
      new RegExp(en.pinResend.replace(/[.?]/g, "\\$&")),
    );
    await expect(first).toHaveValue("");
    await expect(page.getByLabel(en.pinConfirmLabel)).toHaveValue("");
    // Said once, on the focused field only.
    await expect(page.getByLabel(en.pinConfirmLabel)).not.toHaveAttribute("aria-invalid", "true");
    await expect(page.locator("main").getByText(en.pinResend)).toHaveCount(1);
    expect(gw.calls.filter((c) => c.path === `${AUTH}/setPin`)).toHaveLength(1);
    await first.fill("4826");
    await page.getByLabel(en.pinConfirmLabel).fill("4826");
    await page.getByRole("button", { name: en.pinSave }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(en.resetDoneTitle);
    expect(gw.calls.filter((c) => c.path === `${AUTH}/setPin`).map((c) => c.body)).toEqual([
      { pin: "4826", pinConfirm: "4826", emailPass: "p".repeat(43) },
      { pin: "4826", pinConfirm: "4826", emailPass: "p".repeat(43) },
    ]);
  });

  test("with neither factor: the support message, and no PIN is set", async ({ page }) => {
    const gw = await fakeServices(page, { [`${AUTH}/resolveLink`]: view("pin_reset") });
    await page.goto(PAGE);
    await page.getByRole("button", { name: en.resetNeither }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(en.supportTitle);
    expect(gw.calls.some((c) => c.path === `${AUTH}/setPin`)).toBe(false);
  });
});

test("unfreeze: the code, then the PIN, lifts the freeze", async ({ page }) => {
  const gw = await fakeServices(page, {
    [`${AUTH}/resolveLink`]: view("unfreeze"),
    ...CODE_ROUTES,
    [`${AUTH}/unfreeze`]: { body: { ok: true } },
  });
  await page.goto(PAGE);
  await passCode(page);
  expect(purposeSent(gw.calls)).toBe("unfreeze");
  await page.getByRole("button", { name: en.resetNeither }).click();
  await page.getByLabel(en.pinLabel, { exact: true }).fill("4826");
  await page.getByRole("button", { name: en.unfreezeButton }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(en.unfreezeDoneTitle);
  await expectAccessible(page);
});

/** The emailed-code check (FactorCheck): each pass it hands out is new ("p1", "p2", ...). */
const EMAIL_PASS_ROUTES = {
  [`${AUTH}/startEmailCode`]: { body: { expiresAt: "2026-12-04T23:00:00Z" } },
  [`${AUTH}/finishEmailCode`]: (_b: unknown, n: number) => ({
    body: { emailPass: `p${String(n)}`.padEnd(43, "p"), expiresAt: "2026-12-04T23:00:00Z" },
  }),
};
const emailPass = (n: number) => `p${String(n)}`.padEnd(43, "p");

async function passEmailCheck(page: Page): Promise<void> {
  await page.getByRole("button", { name: en.resetUseEmail }).click();
  await page.getByLabel(en.emailCodeLabel).fill("654321");
  await page.getByRole("button", { name: en.continue }).click();
}

test("unfreeze: a wrong PIN spent the pass, so the check runs again before the next try", async ({
  page,
}) => {
  const gw = await fakeServices(page, {
    [`${AUTH}/resolveLink`]: view("unfreeze"),
    ...CODE_ROUTES,
    ...EMAIL_PASS_ROUTES,
    [`${AUTH}/unfreeze`]: (_b, n) => (n === 1 ? err("PIN_INCORRECT") : { body: { ok: true } }),
  });
  await page.goto(PAGE);
  await passCode(page);
  await passEmailCheck(page);
  await page.getByLabel(en.pinLabel, { exact: true }).fill("2580");
  await page.getByRole("button", { name: en.unfreezeButton }).click();
  // Back to the check, told why: the PIN field is gone until a new pass is taken.
  await expect(page.locator("main").getByText(en.pinIncorrect)).toBeVisible();
  await expect(page.getByRole("button", { name: en.resetUseEmail })).toBeVisible();
  await expectAccessible(page);
  await passEmailCheck(page);
  await page.getByLabel(en.pinLabel, { exact: true }).fill("4826");
  await page.getByRole("button", { name: en.unfreezeButton }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(en.unfreezeDoneTitle);
  const sent = gw.calls.filter((c) => c.path === `${AUTH}/unfreeze`).map((c) => c.body);
  expect(sent).toEqual([
    { pin: "2580", emailPass: emailPass(1) },
    { pin: "4826", emailPass: emailPass(2) },
  ]);
});

test("a new step has the focus as it is drawn, so digits typed at once are not lost", async ({
  page,
}) => {
  // Read right after each change to the page, before the browser does anything else.
  await page.addInitScript(() => {
    const steps: [string, boolean][] = [];
    Object.assign(window, { __steps: steps });
    let last = "";
    new MutationObserver(() => {
      const heading = document.querySelector("h1");
      const title = heading?.textContent ?? "";
      if (title === last) return;
      last = title;
      steps.push([title, document.activeElement === heading]);
    }).observe(document, { childList: true, characterData: true, subtree: true });
  });
  await fakeServices(page, {
    [`${AUTH}/resolveLink`]: view("unfreeze"),
    ...CODE_ROUTES,
    ...EMAIL_PASS_ROUTES,
  });
  await page.goto(PAGE);
  await passCode(page);
  await passEmailCheck(page);
  await expect(page.getByLabel(en.pinLabel, { exact: true })).toBeVisible();
  const steps = await page.evaluate(
    () => (window as { __steps?: [string, boolean][] }).__steps ?? [],
  );
  expect(steps.slice(-3)).toEqual([
    [en.unfreezeTitle, true],
    [en.emailCodeTitle, true],
    [en.unfreezeTitle, true],
  ]);
});

test.describe("factor page: a spent pass", () => {
  test("a PIN sent again after a dropped answer, whose pass was spent, goes back to the check, then adds", async ({
    page,
  }) => {
    const gw = await fakeServices(page, {
      [`${AUTH}/resolveLink`]: view("factor"),
      ...CODE_ROUTES,
      ...EMAIL_PASS_ROUTES,
      [`${AUTH}/startFactorAdd`]: (_b, n) =>
        n === 1
          ? DROPPED
          : n === 2
            ? err("FORBIDDEN", 403)
            : {
                body: {
                  registrationTicket: "t".repeat(43),
                  registrationExpiresAt: "2026-12-04T23:00:00Z",
                },
              },
    });
    await page.goto(PAGE);
    await passCode(page);
    await page.getByRole("button", { name: en.factorAddEmail }).click();
    await passEmailCheck(page);
    await page.getByLabel(en.pinLabel, { exact: true }).fill("4826");
    await page.getByRole("button", { name: en.continue }).click();
    // A dropped answer to a PIN call is never sent again by itself: the PIN is asked for again.
    await expect(page.locator("main").getByText(en.pinResend)).toBeVisible();
    await page.getByLabel(en.pinLabel, { exact: true }).fill("4826");
    await page.getByRole("button", { name: en.continue }).click();
    await expect(page.getByRole("button", { name: en.resetUseEmail })).toBeVisible();
    await passEmailCheck(page);
    await page.getByLabel(en.pinLabel, { exact: true }).fill("4826");
    await page.getByRole("button", { name: en.continue }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(en.emailTitle);
    const passes = gw.calls
      .filter((c) => c.path === `${AUTH}/startFactorAdd`)
      .map((c) => (c.body as { emailPass?: string }).emailPass);
    expect(passes).toEqual([emailPass(1), emailPass(1), emailPass(2)]);
  });

  test("a wrong PIN and one FORBIDDEN go back to the check; a second FORBIDDEN is refused", async ({
    page,
  }) => {
    const gw = await fakeServices(page, {
      [`${AUTH}/resolveLink`]: view("factor"),
      ...CODE_ROUTES,
      ...EMAIL_PASS_ROUTES,
      [`${AUTH}/removeFactor`]: (_b, n) => (n === 1 ? err("PIN_INCORRECT") : err("FORBIDDEN", 403)),
    });
    await page.goto(PAGE);
    await passCode(page);
    await page.getByRole("button", { name: en.factorRemoveEmail }).click();
    for (const pin of ["2580", "4826"]) {
      await passEmailCheck(page);
      await page.getByLabel(en.pinLabel, { exact: true }).fill(pin);
      await page.getByRole("button", { name: en.continue }).click();
      await expect(page.getByRole("button", { name: en.resetUseEmail })).toBeVisible();
    }
    await passEmailCheck(page);
    await page.getByLabel(en.pinLabel, { exact: true }).fill("4826");
    await page.getByRole("button", { name: en.continue }).click();
    await expect(page.getByText(en.factorRefused)).toBeVisible();
    expect(gw.calls.filter((c) => c.path === `${AUTH}/removeFactor`)).toHaveLength(3);
  });

  test("a passkey not added (Not now) never says it counts after 72 hours", async ({ page }) => {
    await fakeServices(page, {
      [`${AUTH}/resolveLink`]: view("factor"),
      ...CODE_ROUTES,
      [`${AUTH}/startFactorAdd`]: {
        body: { registrationTicket: "t".repeat(43), registrationExpiresAt: "2026-12-04T23:00:00Z" },
      },
      [`${AUTH}/startPasskeyRegistration`]: {
        body: {
          options: {
            challenge: "Y2hhbGxlbmdlLWNoYWxsZW5nZS1jaGFsbGVuZ2U",
            timeout: 60000,
            rp: { id: "localhost", name: "Hey Dovo" },
            user: { id: "dXNlci1oYW5kbGU", name: "dXNlci1oYW5kbGU", displayName: "Hey Dovo" },
            pubKeyCredParams: [{ type: "public-key", alg: -7 }],
            attestation: "none",
            authenticatorSelection: { residentKey: "required", userVerification: "required" },
          },
          expiresAt: "2026-12-04T23:00:00Z",
        },
      },
    });
    await page.goto(PAGE);
    await passCode(page);
    await page.getByRole("button", { name: en.factorAddPasskey }).click();
    await page.getByRole("button", { name: en.resetNeither }).click();
    await page.getByLabel(en.pinLabel, { exact: true }).fill("4826");
    await page.getByRole("button", { name: en.continue }).click();
    // The offer shows only where the browser has WebAuthn (`passkeysSupported`); Playwright's
    // WebKit on Linux has none, so there the page skips the offer itself, as it should, and the
    // outcome below is the same.
    if (await page.evaluate(() => typeof window.PublicKeyCredential === "function")) {
      await page.getByRole("button", { name: en.passkeySkip }).click();
    }
    await expect(page.getByText(en.factorRefused)).toBeVisible();
    await expect(page.getByText(en.factorWait)).toHaveCount(0);
  });
});

test("a dropped first answer offers Try again, which loads the page", async ({ page }) => {
  await fakeServices(page, {
    [`${AUTH}/resolveLink`]: (_b, n) => (n === 1 ? DROPPED : view("not_me")),
  });
  await page.goto(PAGE);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(en.retryTitle);
  await expectAccessible(page);
  await page.getByRole("button", { name: en.tryAgain }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(en.notMeTitle);
});

test("Muse link: the code, what Muse may do, then the PIN", async ({ page }) => {
  const gw = await fakeServices(page, {
    [`${AUTH}/resolveLink`]: view("muse_link"),
    ...CODE_ROUTES,
    [`${AUTH}/verifyPin`]: { body: { ok: true } },
  });
  await page.goto(PAGE);
  await passCode(page);
  expect(purposeSent(gw.calls)).toBe("muse_link");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(en.museTitle);
  await expectAccessible(page);
  await page.getByLabel(en.pinLabel, { exact: true }).fill("4826");
  await page.getByRole("button", { name: en.museButton }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(en.museDoneTitle);
});

test("clients: the list, and unlinking one removes it", async ({ page }) => {
  const client = {
    clientId: "01936b2e-7c4a-7d3e-9f21-5a6b7c8d9e0f",
    clientName: "Meta Muse",
    scopes: ["read", "order"],
    linkedAt: "2026-12-01T15:00:00Z",
  };
  const gw = await fakeServices(page, {
    [`${AUTH}/resolveLink`]: view("clients"),
    "mcp-connector-service/listClients": { body: { clients: [client] } },
    "mcp-connector-service/unlinkClient": (_b, n) => (n === 1 ? DROPPED : { body: { ok: true } }),
  });
  await page.goto(PAGE);
  await expect(page.locator(".sp-client__name")).toHaveText("Meta Muse");
  await expectAccessible(page);
  await page.getByRole("button", { name: /Meta Muse/ }).click();
  await page.getByRole("button", { name: en.tryAgain }).click();
  await expect(page.locator("main").getByText(en.clientsEmpty)).toBeVisible();
  const keys = gw.calls
    .filter((c) => c.path === "mcp-connector-service/unlinkClient")
    .map((c) => (c.body as { idempotencyKey: string }).idempotencyKey);
  expect(keys).toHaveLength(2);
  expect(keys[1]).toBe(keys[0]);
});

test("factor cancel: cancels, then offers the freeze", async ({ page }) => {
  const gw = await fakeServices(page, {
    [`${AUTH}/resolveLink`]: view("factor_cancel"),
    [`${AUTH}/cancelFactor`]: { body: { ok: true } },
    [`${AUTH}/freeze`]: { body: { frozen: "account" } },
  });
  await page.goto(PAGE);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(en.factorCancelTitle);
  expect(gw.calls.map((c) => c.path)).toEqual([`${AUTH}/resolveLink`]);
  await page.getByRole("button", { name: en.factorCancelButton }).click();
  await expect(page.getByText(en.factorCancelDone)).toBeVisible();
  await expectAccessible(page);
  await page.getByRole("button", { name: en.notMeButton }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(en.frozenDoneTitle);
});

test("email confirm: opening does nothing, the button confirms", async ({ page }) => {
  const gw = await fakeServices(page, {
    [`${AUTH}/resolveLink`]: view("email_confirm"),
    [`${AUTH}/confirmEmail`]: { body: { ok: true } },
  });
  await page.goto(PAGE);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(en.emailConfirmTitle);
  expect(gw.calls.map((c) => c.path)).toEqual([`${AUTH}/resolveLink`]);
  await page.getByRole("button", { name: en.emailConfirmButton }).click();
  await expect(page.getByText(en.emailConfirmDone)).toBeVisible();
  await expectAccessible(page);
});

test("privacy: the code, then an access request", async ({ page }) => {
  const gw = await fakeServices(page, {
    [`${AUTH}/resolveLink`]: view("privacy"),
    ...CODE_ROUTES,
    "user-service/exportData": { body: { ok: true } },
  });
  await page.goto(PAGE);
  await passCode(page);
  expect(purposeSent(gw.calls)).toBe("privacy");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(en.privacyTitle);
  await expectAccessible(page);
  await page.getByRole("button", { name: en.privacyAccess }).click();
  await expect(page.getByText(en.privacyRequested)).toBeVisible();
});

test("vendor action: names the order, opening and tapping change nothing (D5)", async ({
  page,
}) => {
  const gw = await fakeServices(page, {
    [`${AUTH}/resolveLink`]: view("vendor_action", {
      vendorAction: { action: "ready", orderRef: "D4821", storeName: "Main St" },
    }),
  });
  await page.goto(PAGE);
  await expect(page.getByRole("heading", { level: 1 })).toContainText("D4821");
  await expectAccessible(page);
  await page.getByRole("button", { name: /D4821/ }).click();
  await expect(page.getByText(en.vendorUnavailable)).toBeVisible();
  expect(gw.calls.map((c) => c.path)).toEqual([`${AUTH}/resolveLink`]);
});

test("setup passkey: the prompt opens from the tap and only the public key is sent (Chromium virtual authenticator)", async ({
  page,
  browserName,
  baseURL,
}) => {
  test.skip(browserName !== "chromium", "WebAuthn virtual authenticators are Chromium-only");
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
    },
  });
  const gw = await fakeServices(page, {
    [`${AUTH}/resolveLink`]: view("setup", { pinState: "not_set" }),
    ...CODE_ROUTES,
    "user-service/recordConsent": { body: { ok: true } },
    [`${AUTH}/setPin`]: { body: { ok: true, registrationTicket: "t".repeat(43) } },
    [`${AUTH}/startPasskeyRegistration`]: {
      body: {
        options: {
          challenge: "Y2hhbGxlbmdlLWNoYWxsZW5nZS1jaGFsbGVuZ2U",
          timeout: 60000,
          rp: { id: "localhost", name: "Hey Dovo" },
          user: { id: "dXNlci1oYW5kbGU", name: "dXNlci1oYW5kbGU", displayName: "Hey Dovo" },
          pubKeyCredParams: [{ type: "public-key", alg: -7 }],
          attestation: "none",
          authenticatorSelection: { residentKey: "required", userVerification: "required" },
        },
        expiresAt: "2026-12-04T23:00:00Z",
      },
    },
    [`${AUTH}/finishPasskeyRegistration`]: { body: { ok: true } },
  });
  // A WebAuthn relying party is a domain, never an IP address.
  await page.goto(`${(baseURL ?? "").replace("127.0.0.1", "localhost")}${PAGE}`);
  await passCode(page);
  await page.getByText(en.consentTerms).click();
  await page.getByText(en.consentPrivacy).click();
  await page.getByRole("button", { name: en.continue }).click();
  await page.getByLabel(en.pinLabel, { exact: true }).fill("4826");
  await page.getByLabel(en.pinConfirmLabel).fill("4826");
  await page.getByRole("button", { name: en.pinSave }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(en.passkeyTitle);
  await expectAccessible(page);
  await page.getByRole("button", { name: en.passkeyAdd }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(en.emailTitle);
  const finish = gw.calls.find((c) => c.path === `${AUTH}/finishPasskeyRegistration`);
  const body = JSON.stringify(finish?.body);
  expect(body).toContain("attestationObject");
  expect(body).not.toContain("privateKey");
  expect(finish?.headers["x-link-token"]).toBe("t".repeat(43));
});
