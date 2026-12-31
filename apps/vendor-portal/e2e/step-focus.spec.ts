import { type Page, expect, test } from "@playwright/test";

import { CATALOGUE_TEXT } from "../src/lib/catalogue-i18n";
import { MESSAGES } from "../src/lib/i18n";
import { IMPORT_TEXT } from "../src/lib/import-i18n";
import { chooseFile, fakeStore } from "./fake-store";

/**
 * A new step's heading takes the focus as the step is drawn, so a screen reader hears where it is.
 * Not a moment later: someone quick into the step's first field would lose the focus to it, and
 * what they type would go nowhere (secure-pages had the same, D-262 reading 8).
 */

const t = MESSAGES.en;
const i = IMPORT_TEXT.en;
const LONG = { timeout: 30_000 };

/**
 * Plays someone quick: from here on, as each new step is drawn and before the browser does anything
 * else, its first `field` is taken. Gives back each step's heading, and whether it had the focus
 * just before that.
 */
async function quickInto(
  page: Page,
  heading: string,
  field: string,
): Promise<() => Promise<[string, boolean][]>> {
  await page.evaluate(
    ([headingAt, fieldAt]) => {
      const steps: [string, boolean][] = [];
      Object.assign(window, { __steps: steps });
      let last = document.querySelector(headingAt)?.textContent;
      new MutationObserver(() => {
        const at = document.querySelector(headingAt);
        if (at === null || at.textContent === last) return;
        last = at.textContent;
        steps.push([last, document.activeElement === at]);
        document.querySelector<HTMLElement>(fieldAt)?.focus();
      }).observe(document, { childList: true, characterData: true, subtree: true });
    },
    [heading, field] as const,
  );
  return () => page.evaluate(() => (window as { __steps?: [string, boolean][] }).__steps ?? []);
}

/** Whatever the page still does a moment after a step is drawn has been done. */
const settled = (page: Page): Promise<void> =>
  page.evaluate(
    () =>
      new Promise((resolve) => {
        requestAnimationFrame(() => setTimeout(resolve, 100));
      }),
  );

/** The page's first screen opens calm: its heading does not take the focus. */
async function expectCalm(page: Page, heading: string): Promise<void> {
  await settled(page);
  await expect(page.locator(heading)).not.toBeFocused();
}

test("step 1 of the setup: what is typed at once on a new screen is kept", async ({ page }) => {
  await fakeStore(page.context());
  await page.goto("/en/setup/business");
  const grocer = page.getByRole("button", { name: t.group_grocer });
  await expect(grocer).toBeVisible(LONG);
  await expectCalm(page, "h1");
  await grocer.click();
  const steps = await quickInto(page, "h1", "main input");
  const next = page.getByRole("button", { name: t.next });

  await next.click();
  await settled(page);
  await page.keyboard.type("Corner Market");
  await expect(page.getByLabel(t.displayNameLabel)).toHaveValue("Corner Market");
  await page.getByLabel(t.legalNameLabel).fill("Corner Market Inc.");

  await next.click();
  await settled(page);
  await page.keyboard.type("12 Main St");
  await expect(page.getByLabel(t.line1Label)).toHaveValue("12 Main St");

  await page.getByRole("button", { name: t.back }).click();
  await settled(page);
  await expect(page.getByLabel(t.displayNameLabel)).toBeFocused();
  expect(await steps()).toEqual([
    [t.wizTitle, true],
    [t.wizWhereTitle, true],
    [t.wizTitle, true],
  ]);
});

test("step 2 of the setup: a field taken at once on a new screen is kept", async ({ page }) => {
  await fakeStore(page.context());
  await page.goto("/en/setup/where");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.waysTitle_order, LONG);
  await expectCalm(page, "h1");
  const steps = await quickInto(page, "h1", "main input");

  await page.getByRole("button", { name: t.next }).click();
  await settled(page);
  await expect(page.locator("main input").first()).toBeFocused();
  await page.getByRole("button", { name: t.back }).click();
  await settled(page);
  await expect(page.locator("main input").first()).toBeFocused();
  expect(await steps()).toEqual([
    [t.hoursTitle_open, true],
    [t.waysTitle_order, true],
  ]);
});

test("many at once: what is typed at once on a new step is kept", async ({ page, context }) => {
  await fakeStore(context);
  await page.goto("/en/catalogue/import");
  await expect(page.getByRole("heading", { name: i.fileTitle })).toBeVisible(LONG);
  await expectCalm(page, ".vp-imp__title");
  // The first question to answer: the tax on the columns' step, a price on the check's.
  const steps = await quickInto(page, ".vp-imp__title", "#vp-imp-tax input, .vp-imp-need input");

  // Whole numbers, so that dollars or cents is asked before the check.
  await chooseFile(page, "items.csv", "Name,Price\nYam,market price\nRice,1299\nPalm oil,499\n");
  const tax = page.getByRole("radio", { name: CATALOGUE_TEXT.en.tax_grocery });
  await expect(tax).toBeVisible(LONG);
  await settled(page);
  await expect(page.locator("#vp-imp-tax input").first()).toBeFocused();
  await tax.check();
  const toCheck = page.getByRole("button", { name: i.toCheck, exact: true });
  await toCheck.click();
  await expect(page.getByRole("radio", { name: i.dollars })).toBeFocused(LONG);
  await page.getByRole("radio", { name: i.cents }).check();
  await toCheck.click();

  const price = page.locator(".vp-imp-need input").first();
  await expect(price).toBeVisible(LONG);
  await settled(page);
  await page.keyboard.type("7.50");
  await expect(price).toHaveValue("7.50");

  // Back at the columns, where the question about cents still stands and does not take it either.
  await page.getByRole("button", { name: i.toColumns, exact: true }).click();
  await settled(page);
  await expect(page.getByRole("radio", { name: i.cents })).toBeChecked();
  await expect(page.locator("#vp-imp-tax input").first()).toBeFocused();
  expect(await steps()).toEqual([
    [i.matchTitle, true],
    [i.checkTitle, true],
    [i.matchTitle, true],
  ]);
});

test("many at once: an item settled leaves the one taken at once after it", async ({
  page,
  context,
}) => {
  await fakeStore(context);
  await page.goto("/en/catalogue/import");
  await expect(page.getByRole("heading", { name: i.fileTitle })).toBeVisible(LONG);
  const said = ["Yam", "Egusi", "Rice"].map((name) => `${name},market price`).join("\n");
  await chooseFile(page, "items.csv", `Name,Price\n${said}\nPalm oil,4.99\n`);
  await page.getByRole("radio", { name: CATALOGUE_TEXT.en.tax_grocery }).check(LONG);
  await page.getByRole("button", { name: i.toCheck, exact: true }).click();
  const prices = page.locator(".vp-imp-need input");
  await expect(prices).toHaveCount(3, LONG);

  // Someone who goes to the last one as the first is settled, not to the next as the page would.
  await page.evaluate(() => {
    const all = document.querySelectorAll<HTMLElement>(".vp-imp-need input");
    const watch = new MutationObserver(() => {
      if (all[0]?.isConnected === true) return;
      watch.disconnect();
      all[2]?.focus();
    });
    watch.observe(document, { childList: true, subtree: true });
  });
  await prices.first().focus();
  await page.keyboard.type("7.50");
  await page.keyboard.press("Enter");
  await expect(prices).toHaveCount(2, LONG);
  await settled(page);
  await page.keyboard.type("9.00");
  await expect(prices.last()).toHaveValue("9.00");
});
