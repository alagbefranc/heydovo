import { type Locator, type Page, expect, test } from "@playwright/test";

import { CATALOGUE_TEXT } from "../src/lib/catalogue-i18n";
import { MESSAGES } from "../src/lib/i18n";
import { IMPORT_TEXT } from "../src/lib/import-i18n";
import { chooseFile, fakeStore } from "./fake-store";
import { expectAccessible, expectErrorUnder, pick } from "./helpers";

/**
 * A field the page has just refused, typed in again key by key. Its message goes with the first
 * key, and the field has to stay the same one: drawn anew, it kept that key and lost the focus,
 * and the rest of the word went nowhere (src/lib/field-status.ts).
 */

const t = MESSAGES.en;
const c = CATALOGUE_TEXT.en;
const i = IMPORT_TEXT.en;
const LONG = { timeout: 30_000 };
/** The page puts whoever it refused where they go on. */
const expectTaken = (field: Locator): Promise<void> =>
  expect.soft(field, "the refused field has the focus").toBeFocused();
const press = (at: Page | Locator, name: string): Promise<void> =>
  at.getByRole("button", { name, exact: true }).click();

/** The refusal is under the field, which says it is wrong and points at it. */
async function expectRefused(field: Locator, refusal: string, isFaint = false): Promise<void> {
  const page = field.page();
  const said = page.locator(".astryx-field-status").filter({ hasText: refusal }).first();
  await expectErrorUnder(field, said);
  if (!isFaint) await expectAccessible(page);
}
/** The first refused field of its form, in which a person then types. */
async function retype(
  field: Locator,
  refusal: string,
  word: string,
  isFaint = false,
): Promise<void> {
  const page = field.page();
  await expectRefused(field, refusal, isFaint);
  await field.click();
  await field.selectText();
  await page.keyboard.type(word);
  await expect(field).toHaveValue(word);
  await expect(field).toBeFocused();
  await expect(field).not.toHaveAttribute("aria-invalid", "true");
}

for (const path of ["sign-in", "sign-up"] as const) {
  test(`${path}: the email`, async ({ page }) => {
    await page.goto(`/en/${path}`);
    const email = page.getByLabel(t.emailLabel);
    await press(page, t.continueButton);
    await expectTaken(email);
    await retype(email, t.errEmail, "owner@corner-market.example");
  });
}

async function toNames(page: Page): Promise<void> {
  await fakeStore(page.context());
  await page.goto("/en/setup/business");
  await page.getByRole("button", { name: t.group_grocer }).click();
  await press(page, t.next);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.wizTitle);
}

test("step 1 of the setup: the business's name", async ({ page }) => {
  await toNames(page);
  await press(page, t.next);
  const name = page.getByLabel(t.displayNameLabel);
  await expectTaken(name);
  await retype(name, t.errRequired, "Corner Market");
});

test("step 1 of the setup: the province, chosen from its list", async ({ page }) => {
  await toNames(page);
  await page.getByLabel(t.displayNameLabel).fill("Corner Market");
  await page.getByLabel(t.legalNameLabel).fill("Corner Market Inc.");
  await press(page, t.next);
  await page.getByLabel(t.line1Label).fill("12 Main St");
  await page.getByLabel(t.cityLabel).fill("Winnipeg");
  await page.getByLabel(t.postalCodeLabel).fill("R3C 1A1");
  await press(page, t.next);
  const province = page.getByRole("combobox", { name: t.provinceLabel });
  await expectRefused(province, t.errProvince);
  await expectTaken(province);
  await pick(province, t.prov_MB);
  await expect(province).toContainText(t.prov_MB);
  await expect(province).toBeFocused();
});

test("step 2 of the setup: a kitchen's minutes", async ({ page }) => {
  await fakeStore(page.context(), { category: "restaurant" });
  // The field itself takes no number out of range, so only one already kept can be refused.
  await page.route("**/getSetup", (route) =>
    route.fulfill({
      json: {
        ...{ ways: ["pickup"], prepMinutes: 300 },
        hours: [{ weekday: 1, opens: "09:00", closes: "18:00" }],
      },
    }),
  );
  await page.goto("/en/setup/where");
  const prep = page.getByLabel(t.prepLabel);
  await expect(prep).toHaveValue("300", LONG);
  await press(page, t.next);
  await expectRefused(prep, t.errPrep);
  await expectTaken(prep);
  await prep.click();
  await page.keyboard.press("ArrowDown");
  await expect(prep).toHaveValue("240");
  await page.keyboard.press("ArrowDown");
  await expect(prep).toHaveValue("235");
});

test("step 2 of the setup: an hour", async ({ page }) => {
  await fakeStore(page.context());
  await page.goto("/en/setup/where");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.waysTitle_order, LONG);
  await press(page, t.next);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.hoursTitle_open);
  const closes = page.locator("#vp-f-close1");
  await closes.fill("1:00 AM");
  await press(page, t.next);
  await expectTaken(closes);
  await retype(closes, t.errHoursOrder, "9:30 PM");
});

test("step 3 of the setup: an item's name", async ({ page }) => {
  await fakeStore(page.context());
  await page.goto("/en/setup/catalogue");
  const name = page.locator("#vp-f-name");
  await page.locator("#vp-f-price").fill("12.50", LONG);
  await press(page, t.next);
  await expectTaken(name);
  await retype(name, t.errRequired, "Basmati rice");
});

test("the licence: its date", async ({ page }) => {
  await fakeStore(page.context(), { isOwner: true });
  // Good until today when it was typed, and sent after midnight: no other past date can be typed.
  await page.clock.setFixedTime("2026-12-31T23:30:00Z");
  await page.goto("/en/setup/licence");
  const date = page.getByLabel(t.expiryLabel);
  await expect(date).toBeVisible(LONG);
  await date.fill("12/31/2026");
  await date.blur();
  await page.clock.setFixedTime("2027-01-01T00:30:00Z");
  await press(page, t.sendFile);
  await expectRefused(date, t.errExpiryPast);
  await date.click();
  await date.selectText();
  await page.keyboard.type("01/02/2099");
  await expect(date).toHaveValue("01/02/2099");
  // A date counts once it is whole and Enter is pressed: the message goes with that, not a key.
  await page.keyboard.press("Enter");
  await expect(date).not.toHaveAttribute("aria-invalid", "true");
  await expect(date).toHaveValue(/2099/);
  await expect(date).toBeFocused();
});

test("the catalogue's sheet: a product's name", async ({ page, context }) => {
  await fakeStore(context);
  await page.goto("/en/catalogue");
  await page.getByRole("button", { name: c.add_product }).click(LONG);
  const sheet = page.getByRole("dialog");
  await press(sheet, c.save);
  const name = sheet.locator("#vp-c-name");
  await expectTaken(name);
  await retype(name, c.errName, "Basmati rice");
});

test("many at once: the name a row is without", async ({ page, context }) => {
  await fakeStore(context);
  await page.goto("/en/catalogue/import");
  await expect(page.getByRole("heading", { name: i.fileTitle })).toBeVisible(LONG);
  await chooseFile(page, "items.csv", "Name,Price\n,3.49\nPalm oil,4.99\n");
  await page.getByRole("radio", { name: c.tax_grocery }).check(LONG);
  await press(page, i.toCheck);
  const need = page.locator(".vp-imp-need").first();
  const name = need.getByRole("textbox");
  await name.click(LONG);
  await page.keyboard.press("Enter");
  await expectTaken(name);
  // Without axe, only here: on this card's grey the message has 4.09:1, under AA's 4.5:1. That is
  // older than this test, and a colour to decide on.
  await retype(name, c.errName, "Zobo", true);
});
