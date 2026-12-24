import { readFileSync } from "node:fs";
import { join } from "node:path";

import { type BrowserContext, type Locator, type Page, expect, test } from "@playwright/test";

import { expectAccessible, expectNoBlue, expectNoCspViolations, watchCsp } from "../e2e/helpers";
import { CATALOGUE_TEXT, catalogueWords } from "../src/lib/catalogue-i18n";
import { type Lang, fill } from "../src/lib/i18n";
import {
  type SeedOptions,
  productRows,
  seedHours,
  seedLocation,
  seedProduct,
  seedTeamMember,
  seedVendorPerson,
  serviceRows,
} from "./db";
import { asOwnClient, signedIn } from "./stack";

/**
 * Products, Menu and Services on the real stack (D-210): what the form saves is read back from
 * Postgres, a photo goes through the browser's own copy, catalogue-quotes-service, its bucket and
 * back to the list, an edit leaves the fields it does not show alone, a lost answer never adds an
 * item twice, and staff can switch stock and nothing else. Axe, CSP, no blue and the screen's width
 * at 390 and 1440 px. With E2E_SHOTS_DIR it photographs each screen.
 */
test.skip(process.env["E2E_REAL_SKIP"] !== undefined, process.env["E2E_REAL_SKIP"] ?? "");

test.beforeEach(async ({ context }, info) => {
  await asOwnClient(context, info.testId);
});

const en = CATALOGUE_TEXT.en;
const products = catalogueWords("en", "product", "store");
const LONG = { timeout: 30_000 };
const dir = process.env["E2E_SHOTS_DIR"];
const isPhone = () => test.info().project.name.includes("mobile");

async function shot(page: Page, name: string): Promise<void> {
  if (dir === undefined) return;
  await page.waitForFunction(() =>
    document.getAnimations().every((a) => a.playState !== "running"),
  );
  const open = await page.getByRole("dialog").count();
  await page.screenshot({
    path: `${dir}/${name}-${test.info().project.name}.png`,
    fullPage: open === 0,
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

const sheet = (page: Page, name: string): Locator => page.getByRole("dialog", { name });
const field = (within: Locator, name: string): Locator => within.getByRole("textbox", { name });
/** An error under its field; Astryx repeats it in a live region for screen readers. */
const said = (within: Locator, text: string): Locator => within.getByText(text).first();
const toast = (page: Page, text: string): Locator =>
  page.getByText(text, { exact: true }).filter({ visible: true });
const item = (page: Page, name: string): Locator => page.getByRole("row").filter({ hasText: name });

const picture = (): { name: string; mimeType: string; buffer: Buffer } => ({
  name: "jar.webp",
  mimeType: "image/webp",
  buffer: readFileSync(join(import.meta.dirname, "../public/photos/objects/jar.webp")),
});

for (const lang of ["en", "fr"] as const satisfies readonly Lang[]) {
  const t = CATALOGUE_TEXT[lang];
  const words = catalogueWords(lang, "product", "store");

  test(`the owner adds a product with a photo, then sells out of it (${lang})`, async ({
    page,
    context,
  }) => {
    const csp = await watchCsp(page);
    const { vendorId, locationId } = await openStore(context);
    await page.goto(`/${lang}/catalogue`);
    await expect(page.getByRole("heading", { name: words.empty })).toBeVisible(LONG);
    await checks(page, csp);
    await shot(page, `items-empty-${lang}`);

    await page.getByRole("button", { name: words.add }).click();
    const form = sheet(page, words.fresh);
    // Nothing filled in: what is missing is said beside each field, and the first one is next.
    await form.getByRole("button", { name: t.save }).click();
    await expect(said(form, t.errName)).toBeVisible();
    await expect(said(form, t.errPrice)).toBeVisible();
    await expect(field(form, words.name)).toBeFocused();
    await checks(page, csp);
    await shot(page, `items-errors-${lang}`);

    await field(form, words.name).fill("Huile de palme");
    await field(form, t.price)
      .first()
      .fill(lang === "en" ? "12.99" : "12,99");
    await field(form, t.size).fill("1 L");
    await form.getByRole("radio", { name: t.tax_grocery }).check();
    await form.locator('input[type="file"]').setInputFiles(picture());
    await expect(form.getByRole("listitem").locator("img")).toHaveCount(1, LONG);
    // The photo can land under the pointer, whose hover label then fades in while axe measures.
    await page.mouse.move(0, 0);
    await expect(page.getByRole("tooltip")).toHaveCount(0);
    await checks(page, csp);
    await shot(page, `items-new-${lang}`);
    await form.getByRole("button", { name: t.save }).click();

    await expect(toast(page, fill(t.added, { name: "Huile de palme" }))).toBeVisible(LONG);
    await expect(form).toBeHidden();
    const row = item(page, "Huile de palme");
    await expect(row).toContainText(lang === "en" ? "$12.99" : /12,99.\$/);
    const [saved] = productRows(vendorId, "Huile de palme");
    expect(saved).toMatchObject({
      location_id: locationId,
      price_cents: 1299,
      size_label: "1 L",
      tax_category: "grocery",
      in_stock: true,
      active: true,
    });
    expect(saved?.["image_keys"]).toHaveLength(1);
    // The small copy, read back from the store's bucket.
    await expect
      .poll(() => row.locator("img").evaluate((img: HTMLImageElement) => img.naturalWidth), LONG)
      .toBeGreaterThan(0);

    await row
      .getByRole("switch", { name: fill(t.stockSwitch, { name: "Huile de palme" }) })
      .click();
    await expect(toast(page, fill(t.nowOut, { name: "Huile de palme" }))).toBeVisible(LONG);
    expect(productRows(vendorId, "Huile de palme")[0]).toMatchObject({ in_stock: false });
    await checks(page, csp);
    await shot(page, `items-list-${lang}`);

    await page.getByRole("tab", { name: t.out }).click();
    await expect(item(page, "Huile de palme")).toBeVisible(LONG);
    await page.getByRole("tab", { name: words.in, exact: true }).click();
    await expect(page.getByRole("heading", { name: t.empty_in })).toBeVisible(LONG);
  });
}

test("the photo sent carries nothing the camera wrote in the file", async ({ page, context }) => {
  const { vendorId } = await openStore(context);
  await page.goto("/en/catalogue");
  await page.getByRole("button", { name: products.add }).click(LONG);
  const form = sheet(page, products.fresh);
  await field(form, products.name).fill("Yam");
  await field(form, en.price).first().fill("5");
  await form.getByRole("radio", { name: en.tax_grocery }).check();

  // A real JPEG with an Exif block put in, as a phone writes the place it was taken.
  const plain = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 2400;
    canvas.height = 1200;
    canvas.getContext("2d")?.fillRect(0, 0, 1200, 1200);
    return canvas.toDataURL("image/jpeg").split(",")[1] ?? "";
  });
  const jpeg = Buffer.from(plain, "base64");
  const place = Buffer.from("Exif\0\0GPSLatitude 49.8951 GPSLongitude -97.1384");
  const size = Buffer.alloc(2);
  size.writeUInt16BE(place.length + 2);
  const tagged = Buffer.concat([
    jpeg.subarray(0, 2),
    Buffer.from([0xff, 0xe1]),
    size,
    place,
    jpeg.subarray(2),
  ]);
  await form.locator('input[type="file"]').setInputFiles([
    { name: "yam.jpg", mimeType: "image/jpeg", buffer: tagged },
    { name: "notes.png", mimeType: "image/png", buffer: Buffer.from("not a picture") },
  ]);
  await expect(said(form, en.photo_unreadable)).toBeVisible(LONG);
  const upload = page.waitForRequest((r) => r.url().endsWith("/uploadProductImage"));
  await form.getByRole("button", { name: en.save }).click();
  const body = (await upload).postDataJSON() as { contentBase64: string };
  const sent = Buffer.from(body.contentBase64, "base64");
  expect(sent.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
  expect(sent.includes("Exif")).toBe(false);
  expect(sent.includes("GPS")).toBe(false);
  await expect(toast(page, fill(en.added, { name: "Yam" }))).toBeVisible(LONG);
  expect(productRows(vendorId, "Yam")[0]?.["image_keys"]).toHaveLength(1);
});

test("an edit changes what was changed and leaves the rest of the listing alone", async ({
  page,
  context,
}) => {
  const csp = await watchCsp(page);
  const { vendorId, locationId } = await openStore(context);
  seedProduct(vendorId, locationId, "Palm oil");
  const [before] = productRows(vendorId, "Palm oil");
  await page.goto("/en/catalogue");
  await page.getByRole("button", { name: "Palm oil", exact: true }).click(LONG);
  const form = sheet(page, products.edit);
  await expect(field(form, products.name)).toHaveValue("Palm oil", LONG);
  // The sale price is folded open: what is earned rests on it.
  await expect(field(form, en.sale)).toHaveValue("10.99");
  await checks(page, csp);
  await shot(page, "items-edit-en");
  await field(form, en.price).first().fill("13.49");
  await form.getByRole("button", { name: en.save }).click();
  await expect(toast(page, fill(en.saved, { name: "Palm oil" }))).toBeVisible(LONG);
  const [after] = productRows(vendorId, "Palm oil");
  expect({ ...after, updated_at: undefined }).toEqual({
    ...before,
    price_cents: 1349,
    updated_at: undefined,
  });

  // Hidden from customers: from the row's menu, or on a phone from its sheet.
  if (isPhone()) {
    await page.getByRole("button", { name: "Palm oil", exact: true }).click();
    const again = sheet(page, products.edit);
    await again.getByRole("radio", { name: en.hidden }).click(LONG);
    await again.getByRole("button", { name: en.save }).click();
    await expect(toast(page, fill(en.saved, { name: "Palm oil" }))).toBeVisible(LONG);
  } else {
    await page.getByRole("button", { name: fill(en.moreFor, { name: "Palm oil" }) }).click();
    await page.getByRole("menuitem", { name: en.hide }).click();
    await expect(toast(page, fill(en.nowHidden, { name: "Palm oil" }))).toBeVisible(LONG);
  }
  await expect(item(page, "Palm oil").getByText(en.hidden, { exact: true })).toBeVisible(LONG);
  const [hidden] = productRows(vendorId, "Palm oil");
  expect({ ...hidden, updated_at: undefined }).toEqual({
    ...after,
    active: false,
    updated_at: undefined,
  });
});

test("a save whose answer is lost says so, and saving again adds nothing twice", async ({
  page,
  context,
}) => {
  const { vendorId } = await openStore(context);
  await page.route(
    "**/api/catalogue-quotes-service/upsertProduct",
    async (route) => {
      await route.fetch();
      await route.abort();
    },
    { times: 1 },
  );
  await page.goto("/en/catalogue");
  await page.getByRole("button", { name: products.add }).click(LONG);
  const form = sheet(page, products.fresh);
  await field(form, products.name).fill("Egusi");
  await field(form, en.price).first().fill("9.99");
  await form.getByRole("radio", { name: en.tax_grocery }).check();
  await form.getByRole("button", { name: en.save }).click();
  await expect(said(form, en.err_unsure)).toBeVisible(LONG);
  expect(productRows(vendorId, "Egusi")).toHaveLength(1);
  // Changed before trying again: still the one product, with the new price.
  await field(form, en.price).first().fill("8.99");
  await form.getByRole("button", { name: en.save }).click();
  await expect(toast(page, fill(en.added, { name: "Egusi" }))).toBeVisible(LONG);
  const rows = productRows(vendorId, "Egusi");
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ price_cents: 899 });
});

test("stock switched elsewhere while the form is open stays as it was switched", async ({
  page,
  context,
}) => {
  const { vendorId, locationId } = await openStore(context);
  seedProduct(vendorId, locationId, "Palm oil");
  await page.goto("/en/catalogue");
  await page.getByRole("button", { name: "Palm oil", exact: true }).click(LONG);
  const form = sheet(page, products.edit);
  await field(form, en.description).fill("Now in glass bottles.", LONG);

  // Someone at the counter runs out of it.
  const counter = await context.newPage();
  await counter.goto("/en/catalogue");
  await counter
    .getByRole("switch", { name: fill(en.stockSwitch, { name: "Palm oil" }) })
    .click(LONG);
  await expect(toast(counter, fill(en.nowOut, { name: "Palm oil" }))).toBeVisible(LONG);
  await counter.close();

  await form.getByRole("button", { name: en.save }).click();
  await expect(toast(page, fill(en.saved, { name: "Palm oil" }))).toBeVisible(LONG);
  expect(productRows(vendorId, "Palm oil")[0]).toMatchObject({
    description: "Now in glass bottles.",
    in_stock: false,
  });
  // The row says so too, where it stands.
  await expect(item(page, "Palm oil").getByRole("switch")).not.toBeChecked();
});

test("a switch that cannot be confirmed says so, and the list stays", async ({ page, context }) => {
  const { vendorId, locationId } = await openStore(context);
  seedProduct(vendorId, locationId, "Palm oil");
  await page.goto("/en/catalogue");
  const stock = page.getByRole("switch", { name: fill(en.stockSwitch, { name: "Palm oil" }) });
  await expect(stock).toBeVisible(LONG);
  await page.route("**/api/catalogue-quotes-service/**", (route) => route.abort());
  await stock.click();
  await expect(toast(page, en.switchUnread)).toBeVisible(LONG);
  await expect(item(page, "Palm oil")).toBeVisible();
  await expect(page.getByRole("heading", { name: en.failedTitle })).toHaveCount(0);
  await page.unroute("**/api/catalogue-quotes-service/**");
  await stock.click();
  await expect(toast(page, fill(en.nowOut, { name: "Palm oil" }))).toBeVisible(LONG);
  expect(productRows(vendorId, "Palm oil")[0]).toMatchObject({ in_stock: false });
});

test("a picture the service cannot use leaves the form, and the product is listed once", async ({
  page,
  context,
}) => {
  const { vendorId } = await openStore(context);
  await page.addInitScript(() => {
    if (sessionStorage.getItem("seeded") !== null) return;
    sessionStorage.setItem("seeded", "1");
    localStorage.setItem(
      "vp-draft-catalogue",
      JSON.stringify({ items: [{ name: "Stockfish", priceCents: 2200 }] }),
    );
  });
  await page.route("**/api/catalogue-quotes-service/uploadProductImage", (route) =>
    route.fulfill({ status: 400, json: { error: { code: "VALIDATION_FAILED" } } }),
  );
  await page.goto("/en/catalogue");
  const drafts = page.getByRole("region", { name: en.draftTitle });
  await drafts
    .getByRole("button", { name: fill(en.draftAddName, { name: "Stockfish" }) })
    .click(LONG);
  const form = sheet(page, products.fresh);
  await form.getByRole("radio", { name: en.tax_grocery }).check();
  await form.locator('input[type="file"]').setInputFiles(picture());
  await expect(form.getByRole("listitem")).toHaveCount(1, LONG);
  await form.getByRole("button", { name: en.save }).click();
  await expect(said(form, fill(en.photosLeft, { reason: en.photo_unreadable }))).toBeVisible(LONG);
  await expect(form.getByRole("listitem")).toHaveCount(0);
  // Nothing is left to save, and what was typed at set-up is not offered a second time.
  await form.getByRole("button", { name: en.cancel }).click();
  await expect(form).toBeHidden();
  await expect(drafts).toHaveCount(0);
  await expect(item(page, "Stockfish")).toBeVisible(LONG);
  expect(productRows(vendorId, "Stockfish")).toHaveLength(1);
});

test("closing with something typed asks first; nothing typed just closes", async ({
  page,
  context,
}) => {
  const csp = await watchCsp(page);
  await openStore(context);
  await page.goto("/en/catalogue");
  const add = page.getByRole("button", { name: products.add });
  await add.click(LONG);
  const form = sheet(page, products.fresh);
  await form.getByRole("button", { name: en.cancel }).click();
  await expect(form).toBeHidden();
  await expect(add).toBeFocused();

  await add.click();
  await field(form, products.name).fill("Yam");
  await page.keyboard.press("Escape");
  const ask = page.getByRole("alertdialog", { name: en.leaveTitle });
  await expect(ask).toBeVisible();
  await checks(page, csp);
  await shot(page, "items-leave-en");
  await ask.getByRole("button", { name: en.stay }).click();
  await expect(field(form, products.name)).toHaveValue("Yam");
  await form.getByRole("button", { name: en.cancel }).click();
  await ask.getByRole("button", { name: en.leave, exact: true }).click();
  await expect(form).toBeHidden();
  // The next one starts empty.
  await add.click();
  await expect(field(form, products.name)).toHaveValue("");
});

test("Home's Add a product opens the form, filled in from the set-up when chosen there", async ({
  page,
  context,
}) => {
  const { vendorId } = await openStore(context);
  await page.addInitScript(() => {
    if (sessionStorage.getItem("seeded") !== null) return;
    sessionStorage.setItem("seeded", "1");
    localStorage.setItem(
      "vp-draft-catalogue",
      JSON.stringify({
        items: [
          { name: "Plantain chips", priceCents: 450 },
          { name: "Stockfish", priceCents: 2200 },
        ],
      }),
    );
  });
  await page.goto("/en");
  await page.getByRole("link", { name: products.add }).click(LONG);
  const form = sheet(page, products.fresh);
  await expect(form).toBeVisible(LONG);
  await expect(page).toHaveURL((url) => url.pathname === "/en/catalogue" && url.hash === "");
  await form.getByRole("button", { name: en.cancel }).click();

  const drafts = page.getByRole("region", { name: en.draftTitle });
  await shot(page, "items-drafts-en");
  await drafts
    .getByRole("button", { name: fill(en.draftAddName, { name: "Plantain chips" }) })
    .click();
  await expect(field(form, products.name)).toHaveValue("Plantain chips");
  await expect(field(form, en.price).first()).toHaveValue("4.50");
  await form.getByRole("radio", { name: en.tax_prepared_food }).check();
  await form.getByRole("button", { name: en.save }).click();
  await expect(toast(page, fill(en.added, { name: "Plantain chips" }))).toBeVisible(LONG);
  expect(productRows(vendorId, "Plantain chips")).toHaveLength(1);
  // It leaves the list on this device, for good; the other waits.
  await expect(drafts.getByRole("listitem")).toHaveCount(1);
  await page.reload();
  await expect(drafts.getByRole("listitem")).toHaveCount(1, LONG);
  await expect(drafts).toContainText("Stockfish");
});

test("a store with two addresses says which one each item is at", async ({ page, context }) => {
  const csp = await watchCsp(page);
  const { vendorId, locationId } = await openStore(context);
  const second = seedLocation(vendorId);
  seedProduct(vendorId, locationId, "Palm oil");
  await page.goto("/en/catalogue");
  await page.getByRole("button", { name: "Palm oil", exact: true }).click(LONG);
  const form = sheet(page, products.edit);
  await form.getByRole("combobox", { name: en.location }).click(LONG);
  await page.getByRole("option", { name: /9 Side St/ }).click();
  await form.getByRole("button", { name: en.save }).click();
  await expect(toast(page, fill(en.saved, { name: "Palm oil" }))).toBeVisible(LONG);
  expect(productRows(vendorId, "Palm oil")[0]).toMatchObject({ location_id: second });
  if (!isPhone()) await expect(item(page, "Palm oil")).toContainText("9 Side St");
  await checks(page, csp);
});

test("a manager adds at their own address, not the store's first", async ({ page, context }) => {
  const owner = await seedVendorPerson({ storeName: "Corner Market" });
  const first = owner.locationId ?? "";
  const theirs = seedLocation(owner.vendorId);
  seedProduct(owner.vendorId, first, "Palm oil");
  seedProduct(owner.vendorId, theirs, "Egusi");
  await signedIn(context, await seedTeamMember(owner.vendorId, "manager", [theirs]));
  await page.goto("/en/catalogue");
  await expect(item(page, "Egusi")).toBeVisible(LONG);
  await expect(item(page, "Palm oil")).toHaveCount(0);
  await page.getByRole("button", { name: products.add }).click();
  const form = sheet(page, products.fresh);
  await field(form, products.name).fill("Yam");
  await field(form, en.price).first().fill("5");
  await form.getByRole("radio", { name: en.tax_grocery }).check();
  await expect(form.getByRole("combobox", { name: en.location })).toContainText("9 Side St");
  await form.getByRole("button", { name: en.save }).click();
  await expect(toast(page, fill(en.added, { name: "Yam" }))).toBeVisible(LONG);
  expect(productRows(owner.vendorId, "Yam")[0]).toMatchObject({ location_id: theirs });
});

test("a store Hey Dovo paused is told its list is kept, not that it was never approved", async ({
  page,
  context,
}) => {
  const csp = await watchCsp(page);
  await openStore(context, { status: "paused" });
  await page.goto("/en/catalogue");
  await expect(page.getByRole("heading", { name: en.awayTitle })).toBeVisible(LONG);
  await expect(page.getByRole("button", { name: products.add })).toHaveCount(0);
  await checks(page, csp);
  await shot(page, "items-paused-en");
});

test("staff switch stock and see nothing they may not change", async ({ page, context }) => {
  const csp = await watchCsp(page);
  const owner = await seedVendorPerson({ storeName: "Corner Market" });
  const locationId = owner.locationId ?? "";
  seedHours(locationId);
  seedProduct(owner.vendorId, locationId, "Palm oil");
  await signedIn(context, await seedTeamMember(owner.vendorId, "staff", [locationId]));
  // The first answer about who they are is lost: it is asked again, not taken for a yes.
  await page.route("**/getVendorProduct", (route) => route.abort(), { times: 1 });
  await page.goto("/en/catalogue");
  await expect(page.getByText(en.staffNote)).toBeVisible(LONG);
  await expect(page.getByRole("button", { name: products.add })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Palm oil" })).toHaveCount(0);
  await page.getByRole("switch", { name: fill(en.stockSwitch, { name: "Palm oil" }) }).click();
  await expect(toast(page, fill(en.nowOut, { name: "Palm oil" }))).toBeVisible(LONG);
  expect(productRows(owner.vendorId, "Palm oil")[0]).toMatchObject({ in_stock: false });
  await checks(page, csp);
  await shot(page, "items-staff-en");
});

test("a trade adds a service by the hour, then one by quote", async ({ page, context }) => {
  const csp = await watchCsp(page);
  const { vendorId } = await openStore(context, {
    storeName: "Prairie Plumbing",
    kind: "service",
    category: "home_services",
  });
  const words = catalogueWords("en", "service", "onsite");
  await page.goto("/en/catalogue");
  await page.getByRole("button", { name: words.add }).click(LONG);
  const form = sheet(page, words.fresh);
  await field(form, words.name).fill("Plumber by the hour");
  await form.getByRole("radio", { name: en.pricing_hourly }).click();
  await field(form, en.priceHour).fill("110");
  await form.getByRole("combobox", { name: en.minHours }).click();
  await page.getByRole("option", { name: "1 hr 30 min" }).click();
  await field(form, en.callout).first().fill("89");
  await checks(page, csp);
  await shot(page, "items-service-en");
  await form.getByRole("button", { name: en.save }).click();
  await expect(toast(page, fill(en.added, { name: "Plumber by the hour" }))).toBeVisible(LONG);
  expect(serviceRows(vendorId, "Plumber by the hour")[0]).toMatchObject({
    pricing_type: "hourly",
    price_cents: null,
    hourly_rate_cents: 11000,
    min_hours: 1.5,
    callout_fee_cents: 8900,
    emergency_callout_fee_cents: null,
    active: true,
  });

  await page.getByRole("button", { name: words.add }).click();
  await field(form, words.name).fill("Bathroom renovation");
  await form.getByRole("radio", { name: en.pricing_quote }).click();
  await expect(field(form, en.price)).toHaveCount(0);
  await form.getByRole("button", { name: en.save }).click();
  await expect(toast(page, fill(en.added, { name: "Bathroom renovation" }))).toBeVisible(LONG);
  expect(serviceRows(vendorId, "Bathroom renovation")[0]).toMatchObject({
    pricing_type: "quote",
    price_cents: null,
    hourly_rate_cents: null,
  });
  await expect(item(page, "Plumber by the hour")).toContainText(
    "$110.00 an hour + $89.00 call-out",
  );
  await checks(page, csp);
  await shot(page, "items-services-en");

  // Hidden and shown again from the row: nothing else about it changes.
  if (isPhone()) return;
  const [before] = serviceRows(vendorId, "Plumber by the hour");
  for (const [act, done, active] of [
    [en.hide, en.nowHidden, false],
    [en.show, en.nowShown, true],
  ] as const) {
    await page
      .getByRole("button", { name: fill(en.moreFor, { name: "Plumber by the hour" }) })
      .click();
    await page.getByRole("menuitem", { name: act }).click();
    await expect(toast(page, fill(done, { name: "Plumber by the hour" }))).toBeVisible(LONG);
    const [after] = serviceRows(vendorId, "Plumber by the hour");
    expect({ ...after, updated_at: undefined }).toEqual({
      ...before,
      active,
      updated_at: undefined,
    });
  }
});
