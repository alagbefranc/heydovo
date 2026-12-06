import { type FrameLocator, type Page, expect, test } from "@playwright/test";

import { MESSAGES } from "../src/lib/i18n";
import {
  ORDER,
  PAGE,
  TOKEN,
  type Answer,
  expectAccessible,
  expectNoCspViolations,
  fakeServices,
  view,
  watchCsp,
} from "./fake";

/**
 * The pay page's card form against Stripe's test mode (D-152, D-126): the real Worker build, the
 * real Stripe.js from js.stripe.com and a real PaymentIntent in the "heydovo sandbox" account,
 * made here as the wallet makes it (CAD, manual capture, card only), confirmed by the page with
 * Stripe's test cards. The gateway is the in-browser stand-in (e2e/fake.ts): it hands the page
 * that PaymentIntent's client secret, as getPaymentSession does, and answers the order's status.
 * The real wallet and webhook are not in this suite (the order's status flips once Stripe shows
 * the authorisation, read back from Stripe's API); e2e-real does not run order-booking or the
 * wallet yet.
 *
 * Needs TEST_STRIPE_SECRET_KEY (sk_test_) to make the PaymentIntent and the same account's
 * TEST_STRIPE_PUBLISHABLE_KEY in the build (`pnpm e2e:serve` passes it on); without them every
 * test is skipped with the reason, never faked.
 */

const SECRET_KEY = process.env["TEST_STRIPE_SECRET_KEY"] ?? "";
const PUBLISHABLE_KEY = process.env["TEST_STRIPE_PUBLISHABLE_KEY"] ?? "";
const MISSING =
  !SECRET_KEY.startsWith("sk_test_") || !PUBLISHABLE_KEY.startsWith("pk_test_")
    ? "TEST_STRIPE_SECRET_KEY and TEST_STRIPE_PUBLISHABLE_KEY (Stripe test mode) are not set"
    : undefined;

const STRIPE_VERSION = "2025-09-30.clover";
const AUTH = "auth-security-service";

/** Stripe's API with the sandbox's secret key: a GET, or a POST when a form is given. */
async function stripeApi(path: string, form?: Record<string, string>): Promise<unknown> {
  const response = await fetch(`https://api.stripe.com/v1/${path}`, {
    method: form === undefined ? "GET" : "POST",
    headers: {
      authorization: `Bearer ${SECRET_KEY}`,
      "stripe-version": STRIPE_VERSION,
      "content-type": "application/x-www-form-urlencoded",
    },
    ...(form === undefined ? {} : { body: new URLSearchParams(form).toString() }),
  });
  const body: unknown = await response.json();
  if (!response.ok) throw new Error(`Stripe ${path} answered ${String(response.status)}`);
  return body;
}

interface Intent {
  id: string;
  client_secret: string;
  status: string;
  amount: number;
  amount_capturable: number;
  currency: string;
}

/** A PaymentIntent as the wallet makes one for a pay link (D-152): CAD, manual capture, card. */
async function createIntent(amount: number): Promise<Intent> {
  return (await stripeApi("payment_intents", {
    amount: String(amount),
    currency: "cad",
    capture_method: "manual",
    "payment_method_types[]": "card",
    "metadata[purpose]": "secure_pages_e2e",
  })) as Intent;
}

const intents: string[] = [];
test.afterAll(async () => {
  // Nothing is left authorised in the sandbox.
  for (const id of intents) {
    const pi = (await stripeApi(`payment_intents/${id}`)) as Intent;
    if (pi.status !== "canceled" && pi.status !== "succeeded") {
      await stripeApi(`payment_intents/${id}/cancel`, {});
    }
  }
});

/** The pay page with a real PaymentIntent behind getPaymentSession; the order flips when told. */
async function openPayPage(page: Page, locale: "en" | "fr") {
  const intent = await createIntent(ORDER.totals.totalCents);
  intents.push(intent.id);
  const state = { paid: false };
  const gw = await fakeServices(page, {
    [`${AUTH}/resolveLink`]: view("pay_link", { locale }),
    "order-booking-service/getStatus": (): Answer => ({
      body: state.paid ? { ...ORDER, status: "CONFIRMED" } : ORDER,
    }),
    "wallet-payments-service/getPaymentSession": {
      body: {
        clientSecret: intent.client_secret,
        amountCents: ORDER.totals.totalCents,
        expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
      },
    },
  });
  return { intent, state, gw };
}

/** Stripe's card form: the Payment Element's frame. */
function cardFrame(page: Page): FrameLocator {
  return page
    .locator('iframe[name^="__privateStripeFrame"][src*="elements-inner-payment"]')
    .first()
    .contentFrame();
}

async function fillCard(page: Page, number: string): Promise<void> {
  const frame = cardFrame(page);
  await frame.locator('input[name="number"]').fill(number);
  await frame.locator('input[name="expiry"]').fill("12 / 34");
  await frame.locator('input[name="cvc"]').fill("123");
  // The country is Canada by default (en-CA / fr-CA); a postal code only when Stripe asks for one.
  const postal = frame.locator('input[name="postalCode"]');
  if (await postal.isVisible()) await postal.fill("H2S 3L5");
}

async function readIntent(id: string): Promise<Intent> {
  return (await stripeApi(`payment_intents/${id}`)) as Intent;
}

test.describe("pay link: Stripe's card form (test mode)", () => {
  test.skip(MISSING !== undefined, MISSING);
  // One card at a time against the sandbox.
  test.describe.configure({ mode: "serial" });

  for (const locale of ["en", "fr"] as const) {
    const t = MESSAGES[locale];
    const pay = locale === "en" ? "Pay $40.69" : "Payer 40,69 $";

    test(`${locale}: 4242 authorises the hold; the page waits for the confirmation, then says so`, async ({
      page,
    }) => {
      const csp = await watchCsp(page);
      const { intent, state, gw } = await openPayPage(page, locale);
      await page.goto(PAGE);
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.payTitle);
      await page.getByRole("button", { name: pay }).click();
      await expect(page.getByRole("heading", { level: 2, name: t.payCardHeading })).toBeVisible();
      await expect(page.getByRole("button", { name: pay })).toBeEnabled({ timeout: 30_000 });
      await expectAccessible(page);
      await fillCard(page, "4242 4242 4242 4242");
      await page.getByRole("button", { name: pay }).click();
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.payConfirmingTitle, {
        timeout: 30_000,
      });
      // Stripe holds the amount, uncaptured: an authorisation, captured only at fulfilment.
      const held = await readIntent(intent.id);
      expect(held.status).toBe("requires_capture");
      expect(held.amount_capturable).toBe(ORDER.totals.totalCents);
      expect(held.currency).toBe("cad");
      // The webhook's confirmation, as the order's status shows it.
      state.paid = true;
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.payDoneTitle, {
        timeout: 15_000,
      });
      await expectAccessible(page);
      await expectNoCspViolations(page, csp);
      // The client secret never went anywhere but Stripe: not in a URL, not in a call to us.
      expect(page.url()).not.toContain("secret");
      for (const call of gw.calls) {
        expect(JSON.stringify(call)).not.toContain(intent.client_secret);
      }
    });

    test(`${locale}: a declined card shows Stripe's message and stays on the form`, async ({
      page,
    }) => {
      const csp = await watchCsp(page);
      const { intent } = await openPayPage(page, locale);
      await page.goto(PAGE);
      await page.getByRole("button", { name: pay }).click();
      await expect(page.getByRole("button", { name: pay })).toBeEnabled({ timeout: 30_000 });
      await fillCard(page, "4000 0000 0000 0002");
      await page.getByRole("button", { name: pay }).click();
      const alert = page.getByRole("region", { name: t.payCardHeading }).getByRole("alert");
      const declined = locale === "en" ? /declined/i : /refusée/i;
      // Announced on our page; shown once, by Stripe's form under the card number.
      await expect(alert).toContainText(declined, { timeout: 30_000 });
      await expect(alert).toHaveClass(/sp-visually-hidden/);
      await expect(cardFrame(page).getByText(declined)).toBeVisible();
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.payTitle);
      expect((await readIntent(intent.id)).status).toBe("requires_payment_method");
      await expectAccessible(page);
      await expectNoCspViolations(page, csp);
    });
  }

  test("the link token stays on our origin: not in Stripe's frames or requests", async ({
    page,
  }) => {
    // Seen 2026-12-05: Stripe.js writes the page's address, with the token in its path, into the
    // fragment of its frames' URLs (js.stripe.com, m.stripe.network). docs/THREAT_MODEL.md says the
    // token never leaves our origin. The fix (take the token out of the address before Stripe.js
    // loads, which breaks a reload) or accepting it (Stripe as processor, a 30-minute pay-only
    // link) is the owner's decision.
    test.fixme(true, "Stripe.js reads the token from the address: owner decision pending");
    const toStripe: string[] = [];
    page.on("request", (r) => {
      if (new URL(r.url()).hostname.endsWith("stripe.com"))
        toStripe.push(r.url(), r.postData() ?? "");
    });
    await openPayPage(page, "en");
    await page.goto(PAGE);
    await page.getByRole("button", { name: "Pay $40.69" }).click();
    await expect(page.getByRole("button", { name: "Pay $40.69" })).toBeEnabled({ timeout: 30_000 });
    const frames = page
      .frames()
      .filter((f) => f !== page.mainFrame())
      .map((f) => f.url());
    expect([...frames, ...toStripe].filter((s) => s.includes(TOKEN))).toEqual([]);
  });

  test("a 3D Secure card is authenticated in Stripe's frame, then authorised", async ({ page }) => {
    const csp = await watchCsp(page);
    const { intent, state } = await openPayPage(page, "en");
    await page.goto(PAGE);
    await page.getByRole("button", { name: "Pay $40.69" }).click();
    await expect(page.getByRole("button", { name: "Pay $40.69" })).toBeEnabled({
      timeout: 30_000,
    });
    await fillCard(page, "4000 0025 0000 3155");
    await page.getByRole("button", { name: "Pay $40.69" }).click();
    // Stripe's test challenge, inside its own frames on this page (no redirect).
    const challenge = page
      .frameLocator('iframe[name^="__privateStripeFrame"][src*="three-ds-2-challenge"]')
      .frameLocator("iframe#challengeFrame");
    const complete = challenge.getByRole("button", { name: /complete/i });
    // The test bank's page may take the first tap before its script listens: tap until it closes.
    await expect(async () => {
      await complete.click({ timeout: 5_000 });
      await expect(complete).toBeHidden({ timeout: 5_000 });
    }).toPass({ timeout: 45_000 });
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(
      MESSAGES.en.payConfirmingTitle,
      { timeout: 30_000 },
    );
    expect((await readIntent(intent.id)).status).toBe("requires_capture");
    state.paid = true;
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(MESSAGES.en.payDoneTitle, {
      timeout: 15_000,
    });
    expect(page.url()).toContain(PAGE);
    await expectNoCspViolations(page, csp);
  });
});
