import { type BrowserContext, type Page, expect, test } from "@playwright/test";

import { expectAccessible, expectNoBlue, expectNoCspViolations, watchCsp } from "../e2e/helpers";
import { type Lang, MESSAGES, fill } from "../src/lib/i18n";
import { ORDERS_TEXT } from "../src/lib/orders-i18n";
import {
  type SeedOptions,
  isPaused,
  seedHours,
  seedOrder,
  seedSale,
  seedTeamMember,
  seedVendorPerson,
  setOrderStatus,
  setPausedByText,
  setStoreStatus,
} from "./db";
import { asOwnClient, signedIn } from "./stack";

/**
 * Home once the store is open, on the real stack (D-208): what waits is the headline and the one
 * lime button, today's orders come from order-booking-service, the week's figures from
 * wallet-payments-service, and the pause goes to vendor-service, checked in Postgres. Staff get the
 * orders without the money or the pause (owner and manager only). Axe, CSP, no blue and the
 * screen's width at 390 and 1440 px. With E2E_SHOTS_DIR it photographs each screen.
 */
test.skip(process.env["E2E_REAL_SKIP"] !== undefined, process.env["E2E_REAL_SKIP"] ?? "");

test.beforeEach(async ({ context }, info) => {
  await asOwnClient(context, info.testId);
});

const en = MESSAGES.en;
const dir = process.env["E2E_SHOTS_DIR"];

async function shot(page: Page, name: string): Promise<void> {
  if (dir === undefined) return;
  await page.waitForFunction(
    () =>
      document.getAnimations().every((a) => a.playState !== "running") &&
      [...document.images]
        .filter((img) => img.checkVisibility())
        .every((img) => img.complete && img.naturalWidth > 0),
  );
  // A dialog as a person sees it: a full-page shot resizes the page and plays its entrance again.
  const asked = await page.getByRole("alertdialog").count();
  await page.screenshot({
    path: `${dir}/${name}-${test.info().project.name}.png`,
    fullPage: asked === 0,
  });
}

async function checks(page: Page, csp: string[]): Promise<void> {
  await expectAccessible(page);
  await expectNoBlue(page);
  await expectNoCspViolations(page, csp);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
  ).toBeLessThanOrEqual(0);
}

const headline = (page: Page, name: string) => page.getByRole("heading", { level: 1, name });
/** Only what a person sees: the menu is there twice (the sidebar and the phone's page). */
const seen = (page: Page, text: string | RegExp) =>
  page.getByText(text, { exact: typeof text === "string" }).filter({ visible: true });

async function openStore(
  context: BrowserContext,
  options: SeedOptions = {},
): Promise<{ vendorId: string; locationId: string }> {
  const owner = await seedVendorPerson({ storeName: "Corner Market", ...options });
  const locationId = owner.locationId ?? "";
  seedHours(locationId);
  await signedIn(context, owner);
  return { vendorId: owner.vendorId, locationId };
}

for (const lang of ["en", "fr"] as const satisfies readonly Lang[]) {
  const t = MESSAGES[lang];
  const o = ORDERS_TEXT[lang];

  test(`the owner sees what waits, today's orders and the week (${lang})`, async ({
    page,
    context,
  }) => {
    const csp = await watchCsp(page);
    const { vendorId, locationId } = await openStore(
      context,
      lang === "fr" ? { storeName: "Épicerie Lavoie" } : {},
    );
    const first = seedOrder(vendorId, locationId, "pickup");
    const second = seedOrder(vendorId, locationId, "delivery");
    const inHand = seedOrder(vendorId, locationId, "pickup");
    setOrderStatus(inHand.orderId, "PREPARING");
    seedSale(vendorId, 100_000, 5_000, { taxCents: 12_000 });
    seedSale(vendorId, 28_460, 1_423, { taxCents: 3_415 });

    await page.goto(`/${lang}`);
    await expect(headline(page, fill(t.home_new, { count: "2" }))).toBeVisible({ timeout: 30_000 });
    await expect(seen(page, fill(t.pillOpenUntil, { time: t.midnight }))).toHaveCount(1);
    // The one lime button, and the menu's count of the same orders.
    await expect(page.getByRole("link", { name: t.seeNew })).toHaveAttribute(
      "href",
      `/${lang}/orders`,
    );
    await expect(
      page.getByRole("link", { name: new RegExp(`${t.navOrders}.*2`) }).filter({ visible: true }),
    ).toHaveCount(1);

    const today = page.getByRole("region", { name: t.today });
    await expect(today.getByRole("listitem")).toHaveCount(3);
    await expect(today.getByRole("listitem").nth(2)).toContainText(inHand.ref);
    await expect(today.getByRole("listitem").filter({ hasText: first.ref })).toContainText(
      `${fill(o.itemCount, { count: "3" })}, ${o.pickup.toLowerCase()}`,
    );
    await expect(today.getByRole("listitem").filter({ hasText: second.ref })).toContainText(
      o.delivery.toLowerCase(),
    );

    // Two sales: $1,284.60 and their $154.15 of tax, less the 5% fee ($64.23).
    const week = page.getByRole("region", { name: t.week });
    await expect(week).toContainText(lang === "en" ? "$1,284.60" : /1.284,60.\$/, {
      timeout: 30_000,
    });
    await expect(week).toContainText(t.weekTax);
    await expect(week).toContainText(lang === "en" ? "$154.15" : /154,15.\$/);
    await expect(week).toContainText(lang === "en" ? "$1,374.52" : /1.374,52.\$/);
    await expect(week).toContainText(t.weekFee);
    await expect(week.getByText(t.weekRefunds)).toHaveCount(0);
    await checks(page, csp);
    await shot(page, `home-open-${lang}`);

    // A row opens its own order on the Orders page.
    await today.getByRole("link", { name: second.ref }).click();
    await expect(page).toHaveURL(
      (url) => url.pathname === `/${lang}/orders` && url.hash === `#${second.ref}`,
    );
    await expect(
      page.getByRole("region", { name: fill(o.orderTitle, { ref: second.ref }) }),
    ).toBeVisible({ timeout: 30_000 });
    await checks(page, csp);
    await shot(page, `orders-open-${lang}`);
  });
}

test("a new order shows by itself, without a reload", async ({ page, context }) => {
  const { vendorId, locationId } = await openStore(context);
  await page.goto("/en");
  await expect(headline(page, en.home_none)).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole("heading", { name: en.todayEmpty })).toBeVisible();
  await expect(page.getByRole("link", { name: en.seeNew })).toHaveCount(0);
  await shot(page, "home-quiet-en");
  seedOrder(vendorId, locationId);
  await expect(headline(page, en.home_new_one)).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole("link", { name: en.seeNew })).toBeVisible();
});

test("the owner pauses new orders, after a question, and takes them again", async ({
  page,
  context,
}) => {
  const csp = await watchCsp(page);
  const { locationId } = await openStore(context);
  await page.goto("/en");
  const pause = page.getByRole("button", { name: en.pause });
  await expect(pause).toBeVisible({ timeout: 30_000 });

  // Changing one's mind sends nothing.
  await pause.click();
  const ask = page.getByRole("alertdialog");
  await expect(ask).toContainText(en.pauseBody);
  await checks(page, csp);
  await shot(page, "home-pause-ask-en");
  await ask.getByRole("button", { name: en.pauseCancel }).click();
  await expect(ask).toHaveCount(0);
  expect(isPaused(locationId)).toBe(false);

  await pause.click();
  await ask.getByRole("button", { name: en.pauseConfirm, exact: true }).click();
  await expect(headline(page, en.home_paused)).toBeVisible({ timeout: 30_000 });
  await expect(ask).toHaveCount(0);
  expect(isPaused(locationId)).toBe(true);
  await expect(seen(page, en.pillPaused)).toHaveCount(1);
  await expect(pause).toHaveCount(0);
  await checks(page, csp);
  await shot(page, "home-paused-en");

  // The pause holds after a reload, and one tap ends it.
  await page.reload();
  await expect(headline(page, en.home_paused)).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: en.resume }).click();
  await expect(headline(page, en.home_none)).toBeVisible({ timeout: 30_000 });
  expect(isPaused(locationId)).toBe(false);
  await expect(pause).toBeVisible();
});

test("a paused store still sees an order that waits, and can take orders again after", async ({
  page,
  context,
}) => {
  const { vendorId, locationId } = await openStore(context);
  seedOrder(vendorId, locationId);
  await page.goto("/en");
  await page.getByRole("button", { name: en.pause }).click({ timeout: 30_000 });
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: en.pauseConfirm, exact: true })
    .click();
  await expect(seen(page, en.pillPaused)).toHaveCount(1, { timeout: 30_000 });
  // The order that waits stays the one next step; ending the pause is still in reach.
  await expect(headline(page, en.home_new_one)).toBeVisible();
  await expect(page.getByRole("link", { name: en.seeNew })).toBeVisible();
  await page.getByRole("button", { name: en.resume }).click();
  await expect(page.getByRole("button", { name: en.pause })).toBeVisible({ timeout: 30_000 });
  expect(isPaused(locationId)).toBe(false);
});

/** The person comes back to the page (another tab, the phone's lock screen). */
const comesBack = (page: Page) =>
  page.evaluate(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });

test("a pause or a restart by text shows when the person comes back to the page", async ({
  page,
  context,
}) => {
  const { locationId } = await openStore(context);
  await page.goto("/en");
  await expect(page.getByRole("button", { name: en.pause })).toBeVisible({ timeout: 30_000 });
  setPausedByText(locationId, true);
  await comesBack(page);
  await expect(headline(page, en.home_paused)).toBeVisible({ timeout: 10_000 });
  await expect(seen(page, en.pillPaused)).toHaveCount(1);
  setPausedByText(locationId, false);
  await comesBack(page);
  await expect(headline(page, en.home_none)).toBeVisible({ timeout: 10_000 });
});

test("a pause whose answer was lost shows as it is, and never comes back later by itself", async ({
  page,
  context,
}) => {
  const { locationId } = await openStore(context);
  // The service pauses the store, but its answer never reaches the page.
  let lost = 0;
  await page.route("**/api/vendor-service/pauseLocation", async (route) => {
    if (lost > 0) {
      await route.continue();
      return;
    }
    lost += 1;
    await route.fetch();
    await route.abort();
  });
  await page.goto("/en");
  const pause = page.getByRole("button", { name: en.pause });
  await pause.click({ timeout: 30_000 });
  const ask = page.getByRole("alertdialog");
  await ask.getByRole("button", { name: en.pauseConfirm, exact: true }).click();
  await expect(headline(page, en.home_paused)).toBeVisible({ timeout: 30_000 });
  await expect(ask).toHaveCount(0);

  // Ended by text; the next pause is a new request, not the lost one's kept answer.
  setPausedByText(locationId, false);
  await comesBack(page);
  await expect(pause).toBeVisible({ timeout: 10_000 });
  await pause.click();
  await ask.getByRole("button", { name: en.pauseConfirm, exact: true }).click();
  await expect(headline(page, en.home_paused)).toBeVisible({ timeout: 30_000 });
  expect(isPaused(locationId)).toBe(true);
});

test("a pause that cannot be sent says so, and the same dialog can try again", async ({
  page,
  context,
}) => {
  const { locationId } = await openStore(context);
  await page.route("**/api/vendor-service/pauseLocation", (route) => route.abort(), { times: 1 });
  await page.goto("/en");
  await page.getByRole("button", { name: en.pause }).click({ timeout: 30_000 });
  const ask = page.getByRole("alertdialog");
  const yes = ask.getByRole("button", { name: en.pauseConfirm, exact: true });
  await yes.click();
  await expect(ask).toContainText(en.pauseUnsure);
  expect(isPaused(locationId)).toBe(false);
  await yes.click();
  await expect(headline(page, en.home_paused)).toBeVisible({ timeout: 30_000 });
  expect(isPaused(locationId)).toBe(true);
});

test("a pause after Hey Dovo paused the store shows that, not a wrong reason", async ({
  page,
  context,
}) => {
  const { vendorId, locationId } = await openStore(context);
  await page.goto("/en");
  await page.getByRole("button", { name: en.pause }).click({ timeout: 30_000 });
  setStoreStatus(vendorId, "paused");
  const ask = page.getByRole("alertdialog");
  await ask.getByRole("button", { name: en.pauseConfirm, exact: true }).click();
  await expect(headline(page, en.status_paused)).toBeVisible({ timeout: 30_000 });
  await expect(ask).toHaveCount(0);
  await expect(page.getByText(en.pauseRefused)).toHaveCount(0);
  expect(isPaused(locationId)).toBe(false);
});

test("a store with no Orders page still keeps its own time", async ({ page, context }) => {
  await openStore(context, { storeName: "Studio Lavoie", kind: "service", category: "beauty" });
  await page.clock.install();
  await page.goto("/en");
  const day = page.locator(".vp-hello__day");
  await expect(day).not.toBeEmpty({ timeout: 30_000 });
  const before = await day.textContent();
  await page.clock.fastForward("24:00:00");
  await expect(day).not.toHaveText(before ?? "");
});

test("staff see the orders, never the week's money or the pause", async ({ page, context }) => {
  const csp = await watchCsp(page);
  const owner = await seedVendorPerson({ storeName: "Corner Market" });
  const locationId = owner.locationId ?? "";
  seedHours(locationId);
  seedOrder(owner.vendorId, locationId);
  seedSale(owner.vendorId, 128_460, 6_423);
  await signedIn(context, await seedTeamMember(owner.vendorId, "staff", [locationId]));
  const refused = page.waitForResponse((r) => r.url().endsWith("/getVendorEarnings"));
  await page.goto("/en");
  await expect(headline(page, en.home_new_one)).toBeVisible({ timeout: 30_000 });
  expect((await refused).status()).toBe(403);
  await expect(page.getByRole("region", { name: en.week })).toHaveCount(0);
  await expect(page.getByRole("button", { name: en.pause })).toHaveCount(0);
  await checks(page, csp);
  await shot(page, "home-staff-en");
});

test("a store Hey Dovo paused is told so, with no lime button and no pause of its own", async ({
  page,
  context,
}) => {
  const csp = await watchCsp(page);
  await openStore(context, { status: "paused" });
  await page.goto("/en");
  await expect(headline(page, en.status_paused)).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole("status").filter({ hasText: "support@heydovo.com" })).toBeVisible();
  await expect(page.getByRole("button", { name: en.pause })).toHaveCount(0);
  await expect(page.getByRole("button", { name: en.resume })).toHaveCount(0);
  await checks(page, csp);
  await shot(page, "home-store-paused-en");
});

test("an approved service store is told bookings open soon, with no orders or pause", async ({
  page,
  context,
}) => {
  const csp = await watchCsp(page);
  await openStore(context, {
    storeName: "Studio Lavoie",
    kind: "service",
    category: "beauty",
  });
  await page.goto("/en");
  await expect(headline(page, fill(en.homeWelcomeName, { name: "Studio Lavoie" }))).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.getByRole("note")).toContainText(en.bookingsSoonTitle);
  await expect(page.getByRole("region", { name: en.today })).toHaveCount(0);
  await expect(page.getByRole("button", { name: en.pause })).toHaveCount(0);
  await checks(page, csp);
  await shot(page, "home-service-en");
});
