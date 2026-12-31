import { type Page, expect, test } from "@playwright/test";

import { type Lang, MESSAGES, SUPPORT_EMAIL } from "../src/lib/i18n";
import { STRIPE_LINK } from "../src/lib/payouts";
import { STRIPE_PAGE, bankPath, fakeBank, refuse, toStripe } from "./bank";
import { fakeStore } from "./fake-store";
import { expectAccessible, expectNoBlue, expectNoCspViolations, watchCsp } from "./helpers";

/**
 * The bank page (D-255) and Get started's step 4 in a real browser, with the wallet and Stripe made
 * up (e2e/bank.ts): one press is one request, the way to Stripe and back with the session kept, and
 * every refusal in words. The Worker is the real one. "Confirm it's you" is in step-up.spec.ts; with
 * E2E_SHOTS_DIR it photographs each state.
 */

const LANGS = ["en", "fr"] as const;
const dir = process.env["E2E_SHOTS_DIR"];
const originOf = (baseURL: string | undefined): string =>
  new URL(baseURL ?? "http://localhost:8796").origin;
const again = (page: Page, lang: Lang) =>
  page.getByRole("button", { name: MESSAGES[lang].payoutsAgain });
const title = (page: Page, name: string) => page.getByRole("heading", { name, exact: true });

/** The screen as a whole: accessible, no blue, no sideways scroll, and its picture. */
async function expectGood(page: Page, name: string): Promise<void> {
  if (dir !== undefined) {
    await page.waitForLoadState("networkidle");
    await page.screenshot({
      path: `${dir}/${name}-${test.info().project.name}.png`,
      animations: "disabled",
      fullPage: true,
    });
  }
  await expectAccessible(page);
  await expectNoBlue(page);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
  ).toBeLessThanOrEqual(0);
}

for (const lang of LANGS) {
  const t = MESSAGES[lang];

  test(`${lang}: to Stripe and back, still signed in, in the same language`, async ({
    page,
    context,
    baseURL,
  }) => {
    const csp = await watchCsp(page);
    await fakeStore(context, { isOwner: true });
    const bank = await fakeBank(context, originOf(baseURL));
    await page.goto(bankPath(lang));
    await expect(title(page, t.bankTitle)).toBeVisible();
    await expect(title(page, t.payoutsSetUp)).toBeVisible();
    await expect(page.getByText(t.payoutsStripeOnly)).toBeVisible();
    await expectGood(page, `bank-${lang}`);
    await expectNoCspViolations(page, csp);
    // Nothing is asked of Stripe before the press.
    expect(bank.keys).toEqual([]);
    await toStripe(page, lang).click();
    await expect(page).toHaveURL(STRIPE_PAGE);
    expect(bank.keys).toHaveLength(1);

    // Stripe's own button brings them back from another site, to an address with no language.
    await page.getByRole("link", { name: "Done" }).click();
    await expect(page).toHaveURL((u) => u.pathname + u.search === `${bankPath(lang)}?done=1`);
    await expect(title(page, t.payoutsBackTitle)).toBeVisible();
    await expect(page.getByText(t.payoutsBackBody)).toBeVisible();
    await expect(toStripe(page, lang)).toHaveCount(0);
    // An open store has no setup to go back to.
    await expect(page.getByRole("link", { name: t.doneButton, exact: true })).toHaveCount(0);
    await expectGood(page, `bank-back-${lang}`);
    // Not taken for finished: Stripe can be opened again, and that is a request of its own.
    await again(page, lang).click();
    await expect(page).toHaveURL(STRIPE_PAGE);
    expect(new Set(bank.keys).size).toBe(2);

    await page.getByRole("link", { name: "Expired" }).click();
    await expect(page).toHaveURL((u) => u.pathname + u.search === `${bankPath(lang)}?refresh=1`);
    await expect(title(page, t.payoutsExpiredTitle)).toBeVisible();
    await expectGood(page, `bank-expired-${lang}`);
    // Never by itself.
    await page.waitForTimeout(1_000);
    expect(bank.keys).toHaveLength(2);
    await toStripe(page, lang).click();
    await expect(page).toHaveURL(STRIPE_PAGE);
    expect(new Set(bank.keys).size).toBe(3);
  });

  test(`${lang}: Get started's step 4 goes the same way`, async ({ page, context, baseURL }) => {
    const csp = await watchCsp(page);
    await fakeStore(context, { isOwner: true, status: "under_review" });
    const bank = await fakeBank(context, originOf(baseURL));
    bank.onAsk = refuse(503, "UNAVAILABLE");
    await page.goto(`/${lang}/setup/payouts`);
    await expect(title(page, t.payoutsTitle)).toBeVisible();
    await expectGood(page, `step-4-${lang}`);
    await expectNoCspViolations(page, csp);
    await toStripe(page, lang).click();
    await expect(page.getByText(t.errPayoutsOpen)).toBeVisible();
    await expect(page.getByText("r-1", { exact: true })).toBeVisible();
    await expectGood(page, `step-4-failed-${lang}`);
    bank.onAsk = undefined;
    await toStripe(page, lang).click();
    await expect(page).toHaveURL(STRIPE_PAGE);
    expect(new Set(bank.keys).size).toBe(2);
    await page.getByRole("link", { name: "Done" }).click();
    await expect(title(page, t.payoutsBackTitle)).toBeVisible();
    // A store that is not open yet has its other steps to go on with.
    await expectGood(page, `bank-back-setup-${lang}`);
    await page.getByRole("link", { name: t.doneButton, exact: true }).click();
    await expect(page).toHaveURL((u) => u.pathname === `/${lang}`);
  });

  test(`${lang}: each refusal is said in words, and the button works again`, async ({
    page,
    context,
    baseURL,
  }) => {
    await fakeStore(context, { isOwner: true });
    const bank = await fakeBank(context, originOf(baseURL));
    await page.goto(bankPath(lang));
    const refusals = [
      [refuse(429, "RATE_LIMITED"), t.errRateLimited, false],
      [refuse(403, "OWNER_ONLY"), t.errPayoutsOwner, false],
      [refuse(403, "FORBIDDEN"), t.errPayoutsRefused, true],
      [refuse(503, "UNAVAILABLE"), t.errPayoutsOpen, true],
    ] as const;
    let asked = 0;
    for (const [answer, words, hasRef] of refusals) {
      bank.onAsk = answer;
      await toStripe(page, lang).click();
      await expect(page.getByRole("alert").getByText(words)).toBeVisible();
      await expect(page.getByText("r-1", { exact: true })).toHaveCount(hasRef ? 1 : 0);
      await expect(toStripe(page, lang)).toBeEnabled();
      // "Not the owner" is asked twice, under the one key: the token is renewed in between.
      asked += words === t.errPayoutsOwner ? 2 : 1;
      expect(bank.keys).toHaveLength(asked);
    }
    expect(new Set(bank.keys).size).toBe(refusals.length);
    await expect(page.getByText(SUPPORT_EMAIL)).not.toHaveCount(0);
    await expectGood(page, `bank-failed-${lang}`);
    // No answer at all: the same words, with no reference to give.
    bank.onAsk = (route) => route.abort();
    await toStripe(page, lang).click();
    await expect.poll(() => bank.keys).toHaveLength(asked + 1);
    await expect(page.getByRole("alert").getByText(t.errPayoutsOpen)).toBeVisible();
    await expect(page.getByText("r-1", { exact: true })).toHaveCount(0);
    // The next press clears the words, and is its own request.
    bank.onAsk = undefined;
    await toStripe(page, lang).click();
    await expect(page).toHaveURL(STRIPE_PAGE);
    expect(new Set(bank.keys).size).toBe(refusals.length + 2);
  });

  for (const [name, store, words] of [
    ["owner", { isOwner: false }, t.payoutsOwnerTitle],
    ["closed", { isOwner: true, status: "closed" }, t.payoutsClosedTitle],
    ["rejected", { isOwner: true, status: "rejected" }, t.reviewTitle_rejected],
  ] as const) {
    test(`${lang}: who Stripe is not opened for (${name}) is told why, with no button`, async ({
      page,
      context,
      baseURL,
    }) => {
      await fakeStore(context, store);
      const bank = await fakeBank(context, originOf(baseURL));
      for (const [path, screen] of [
        [bankPath(lang), "bank"],
        [`/${lang}/setup/payouts`, "step-4"],
      ] as const) {
        await page.goto(path);
        await expect(page.getByText(words, { exact: true })).toBeVisible();
        await expect(toStripe(page, lang)).toHaveCount(0);
        await expectGood(page, `${screen}-${name}-${lang}`);
      }
      expect(bank.keys).toEqual([]);
    });
  }
}

test("a double tap, Enter and a slow answer are one request, and Back finds the button ready", async ({
  page,
  context,
  baseURL,
}) => {
  await fakeStore(context, { isOwner: true });
  const bank = await fakeBank(context, originOf(baseURL));
  let answer: () => void = () => undefined;
  const late = new Promise<void>((resolve) => (answer = resolve));
  bank.onAsk = async (route) => {
    await late;
    await route.fulfill({ json: { url: STRIPE_PAGE } });
  };
  await page.goto(bankPath("en"));
  // Two presses before the page has drawn the first one: only its own guard stops the second.
  await toStripe(page, "en").evaluate((button: HTMLElement) => {
    button.click();
    button.click();
  });
  await toStripe(page, "en").dblclick({ force: true });
  await page.keyboard.press("Enter");
  await page.locator(".vp-bank button").dispatchEvent("click");
  await expect(page.locator(".vp-bank button")).toHaveAttribute("aria-busy", "true");
  await page.waitForTimeout(500);
  expect(bank.keys).toHaveLength(1);
  answer();
  await expect(page).toHaveURL(STRIPE_PAGE);
  await page.goBack();
  await expect(title(page, MESSAGES.en.payoutsSetUp)).toBeVisible();
  bank.onAsk = undefined;
  await toStripe(page, "en").click();
  await expect(page).toHaveURL(STRIPE_PAGE);
  expect(new Set(bank.keys).size).toBe(2);
});

test("a page the browser kept as it was left has its button ready again", async ({
  page,
  context,
  baseURL,
}) => {
  await fakeStore(context, { isOwner: true });
  const bank = await fakeBank(context, originOf(baseURL));
  const never = new Promise<void>(() => undefined);
  bank.onAsk = () => never;
  await page.goto(bankPath("en"));
  await toStripe(page, "en").click();
  const button = page.locator(".vp-bank button");
  await expect(button).toHaveAttribute("aria-busy", "true");
  const shown = (persisted: boolean) =>
    page.evaluate((kept) => {
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: kept }));
    }, persisted);
  // A page that loads anew says so too, and frees nothing.
  await shown(false);
  await expect(button).toHaveAttribute("aria-busy", "true");
  await shown(true);
  await expect(button).not.toHaveAttribute("aria-busy", "true");
  bank.onAsk = undefined;
  await toStripe(page, "en").click();
  await expect(page).toHaveURL(STRIPE_PAGE);
  expect(new Set(bank.keys).size).toBe(2);
});

test("an address that is not Stripe's is never opened", async ({ page, context, baseURL }) => {
  await fakeStore(context, { isOwner: true });
  const bank = await fakeBank(context, originOf(baseURL));
  await page.goto(bankPath("en"));
  for (const url of ["https://connect.stripe.com.evil.example/x", "javascript:alert(1)", 42]) {
    bank.url = url;
    await toStripe(page, "en").click();
    await expect(page.getByRole("alert").getByText(MESSAGES.en.errPayoutsOpen)).toBeVisible();
    await expect(page).toHaveURL((u) => u.pathname === bankPath("en"));
  }
  // Nothing of it is kept or shown.
  const kept = await page.evaluate(() =>
    JSON.stringify([Object.entries(localStorage), Object.entries(sessionStorage)]),
  );
  expect(kept + (await page.content())).not.toContain("evil.example");
});

test("a session that ended goes to sign-in, saying so", async ({ page, context, baseURL }) => {
  await fakeStore(context, { isOwner: true });
  const bank = await fakeBank(context, originOf(baseURL));
  await page.goto(bankPath("en"));
  await expect(toStripe(page, "en")).toBeVisible();
  bank.onAsk = async (route) => {
    await context.clearCookies();
    await refuse(401, "SESSION_INVALID")(route);
  };
  await toStripe(page, "en").click();
  await expect(page).toHaveURL(/\/en\/sign-in\?r=ended$/);
});

test("signed out, the page asks for a sign-in, and its route is guarded like the others", async ({
  page,
  request,
  baseURL,
}) => {
  for (const path of [bankPath("fr"), "/fr/settings/payouts?done=1"]) {
    await page.goto(path);
    await expect(page).toHaveURL((u) => u.pathname === "/fr/sign-in");
  }
  const post = (from: string) =>
    request.post(STRIPE_LINK, { headers: { origin: from }, data: { idempotencyKey: "k" } });
  expect((await post("https://evil.example")).status()).toBe(403);
  expect((await post(originOf(baseURL))).status()).toBe(401);
  expect((await request.get(STRIPE_LINK)).status()).toBe(405);
});
