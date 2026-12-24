import { type BrowserContext, type Page, expect, test } from "@playwright/test";

import { chooseFile, duplicate } from "../e2e/fake-store";
import { expectAccessible, expectNoBlue, expectNoCspViolations, watchCsp } from "../e2e/helpers";
import { CATALOGUE_TEXT } from "../src/lib/catalogue-i18n";
import { type Lang, fill } from "../src/lib/i18n";
import { IMPORT_TEXT, countText, partText } from "../src/lib/import-i18n";
import { ADD_ROWS } from "../src/lib/import-publish";
import { xlsx } from "../test/xlsx";
import {
  type SeedOptions,
  productRows,
  seedHours,
  seedLocation,
  seedProduct,
  seedTeamMember,
  seedVendorPerson,
  sql,
} from "./db";
import { asOwnClient, signedIn } from "./stack";

/**
 * "Add many at once" on the real stack: a till's file through the gateway and
 * catalogue-quotes-service into Postgres; the same file again, which changes prices and nothing
 * else; an answer lost on the way, and the page left half-way, without a double; a second location;
 * and staff, who are refused. The page's own steps are in e2e/import.spec.ts.
 */
test.skip(process.env["E2E_REAL_SKIP"] !== undefined, process.env["E2E_REAL_SKIP"] ?? "");

test.beforeEach(async ({ context }, info) => {
  await asOwnClient(context, info.testId);
});

const LONG = { timeout: 30_000 };
const BULK = "**/api/catalogue-quotes-service/bulkUpload";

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

/** From the file to the check, with the columns as they were matched. */
async function check(page: Page, lang: Lang, bytes: string | Buffer): Promise<void> {
  const t = IMPORT_TEXT[lang];
  await expect(page.getByRole("heading", { name: t.fileTitle })).toBeVisible(LONG);
  await chooseFile(page, "items.csv", bytes);
  await page.getByRole("radio", { name: CATALOGUE_TEXT[lang].tax_grocery }).check(LONG);
  await page.getByRole("button", { name: t.toCheck }).click();
  await expect(page.getByRole("heading", { name: t.checkTitle })).toBeVisible(LONG);
}
const publish = (page: Page, lang: Lang, n: number): Promise<void> =>
  page.getByRole("button", { name: countText(lang, "publish", n), exact: true }).click();

const count = (vendorId: string): number =>
  Number(sql(`select count(*) from catalogue.products where vendor_id = '${vendorId}';`));
const list = (n: number): string =>
  ["Name,Price", ...Array.from({ length: n }, (_, i) => `Item ${String(i)},5.00`)].join("\n");

const FILES: Readonly<Record<Lang, string | Buffer>> = {
  en: 'Item,Size,Price,Description\nRice,10 lb,$12.99,"Aged, ""long"" grain"\n=Yam,,"$1,299.00",\n',
  fr: Buffer.from(
    'Produit;Format;Prix;Description\r\nPâté;10 lb;12,99 $;"Vieilli ; ""long"""\r\n=Igname;;1 299,00;\r\n',
    "latin1",
  ),
};

for (const lang of ["en", "fr"] as const satisfies readonly Lang[]) {
  const t = IMPORT_TEXT[lang];

  test(`a till's file is on the list, and again it only changes prices (${lang})`, async ({
    page,
    context,
  }) => {
    const csp = await watchCsp(page);
    const { vendorId, locationId } = await openStore(context);
    await page.goto(`/${lang}/catalogue`);
    await page.getByRole("link", { name: t.title }).click(LONG);
    await check(page, lang, FILES[lang]);
    await publish(page, lang, 2);
    await expect(page.getByRole("heading", { name: countText(lang, "done", 2) })).toBeVisible(LONG);
    await expectAccessible(page);
    await expectNoBlue(page);
    await expectNoCspViolations(page, csp);

    const [first, second] = lang === "en" ? ["Rice", "Yam"] : ["Pâté", "Igname"];
    expect(productRows(vendorId, first)).toMatchObject([
      {
        ...{ location_id: locationId, price_cents: 1299, size_label: "10 lb" },
        ...{ tax_category: "grocery", category: "groceries", in_stock: true, active: true },
        description: lang === "en" ? 'Aged, "long" grain' : 'Vieilli ; "long"',
      },
    ]);
    expect(productRows(vendorId, second)).toMatchObject([
      { price_cents: 129900, size_label: null, description: null },
    ]);

    // Since then the store sold out of one and gave it another tax type and words of its own.
    sql(`update catalogue.products
         set in_stock = false, tax_category = 'general', description = 'Ours', brand = 'House',
             stock_qty = 3, image_keys = array['k1']
         where vendor_id = '${vendorId}' and size_label = '10 lb';`);
    const [before] = productRows(vendorId, first);
    await page.getByRole("button", { name: t.another }).click();
    const dearer = FILES[lang]
      .toString("latin1")
      .replace("12.99", "13.49")
      .replace("12,99", "13,49");
    await check(page, lang, Buffer.from(dearer, lang === "en" ? "utf8" : "latin1"));
    await expect(page.getByRole("button", { name: `${t.sameTitle} (1)` })).toBeVisible();
    await publish(page, lang, 1);
    await expect(page.getByRole("heading", { name: countText(lang, "done", 1) })).toBeVisible(LONG);
    const [after] = productRows(vendorId, first);
    expect({ ...after, updated_at: undefined }).toEqual({
      ...before,
      price_cents: 1349,
      updated_at: undefined,
    });
    expect(count(vendorId)).toBe(2);

    // The list the store goes back to has them.
    await page.getByRole("link", { name: t.seeList }).click();
    await expect(page.getByRole("row").filter({ hasText: "10 lb" })).toContainText(first, LONG);
  });
}

const en = IMPORT_TEXT.en;

test("an Excel file goes to the list as it is, a formula's price to the cent", async ({
  page,
  context,
}) => {
  const { vendorId } = await openStore(context);
  await page.goto("/en/catalogue/import");
  const bytes = xlsx(
    { name: "Notes", rows: [["Call the supplier"]] },
    {
      name: "Menu",
      rows: [
        ["Item", "Size", "Price", "Description"],
        ["Jollof rice", "Large", { formula: "12.99*1.1", value: 14.289 }, "With plantain & 🌶"],
        ["Egusi soup", null, 15],
      ],
    },
  );
  await check(page, "en", Buffer.from(bytes));
  await publish(page, "en", 2);
  await expect(page.getByRole("heading", { name: countText("en", "done", 2) })).toBeVisible(LONG);
  expect(productRows(vendorId, "Jollof rice")).toMatchObject([
    { price_cents: 1429, size_label: "Large", description: "With plantain & 🌶" },
  ]);
  expect(productRows(vendorId, "Egusi soup")).toMatchObject([
    { price_cents: 1500, size_label: null },
  ]);
  expect(count(vendorId)).toBe(2);
});

test("a batch whose answer is lost, and a page left half-way, never add an item twice", async ({
  page,
  context,
}) => {
  const total = ADD_ROWS + 5;
  const { vendorId } = await openStore(context);
  await page.goto("/en/catalogue/import");
  await check(page, "en", list(total));
  // Each batch lands, and nothing comes back.
  await page.route(BULK, async (route) => {
    await route.fetch();
    await route.abort();
  });
  await publish(page, "en", total);
  await expect(
    page.getByRole("heading", { name: partText("en", "pausedTitle", 0, total) }),
  ).toBeVisible(LONG);
  expect(count(vendorId)).toBe(ADD_ROWS);

  await page.unroute(BULK);
  await page.reload();
  await page.getByRole("button", { name: en.carryOn }).click(LONG);
  await expect(page.getByRole("heading", { name: countText("en", "done", total) })).toBeVisible(
    LONG,
  );
  expect(count(vendorId)).toBe(total);
  expect(
    sql(`select count(distinct name) from catalogue.products where vendor_id = '${vendorId}';`),
  ).toContain(String(total));
});

test("the same list from a second device, half-way through the first, is there once", async ({
  page,
  context,
  browser,
}, info) => {
  const total = ADD_ROWS * 2 + 5;
  const owner = await seedVendorPerson({ storeName: "Corner Market" });
  seedHours(owner.locationId ?? "");
  await signedIn(context, owner);
  const phone = await browser.newContext();
  await asOwnClient(phone, `${info.testId}-phone`);
  await signedIn(phone, owner);
  const other = await phone.newPage();
  for (const tab of [page, other]) {
    await tab.goto("/en/catalogue/import");
    await check(tab, "en", list(total));
  }
  // The first batch lands, and before its answer comes back the other device saves the whole list.
  await page.route(BULK, async (route) => {
    const answer = await route.fetch();
    if (count(owner.vendorId) === ADD_ROWS) {
      await publish(other, "en", total);
      await expect(other.getByRole("heading", { name: /items are saved$/ })).toBeVisible(LONG);
    }
    await route.fulfill({ response: answer });
  });
  await publish(page, "en", total);
  await expect(page.getByRole("heading", { name: countText("en", "done", ADD_ROWS) })).toBeVisible({
    timeout: 60_000,
  });
  expect(count(owner.vendorId)).toBe(total);
  expect(
    sql(
      `select count(distinct name) from catalogue.products where vendor_id = '${owner.vendorId}';`,
    ),
  ).toContain(String(total));
  await phone.close();
});

test("a copied tab sends the same batches, which the service adds once", async ({
  page,
  context,
}) => {
  const total = ADD_ROWS + 5;
  const { vendorId } = await openStore(context);
  // As in a browser without locks, where nothing holds the copy back.
  await context.addInitScript(() => {
    Object.defineProperty(Navigator.prototype, "locks", { get: () => undefined });
  });
  await page.goto("/en/catalogue/import");
  await check(page, "en", list(total));
  let letGo = (): void => undefined;
  const isFree = new Promise<void>((resolve) => {
    letGo = resolve;
  });
  await page.route(BULK, async (route) => {
    await isFree;
    await route.fallback();
  });
  await publish(page, "en", total);
  await expect(page.getByRole("heading", { name: en.savingTitle })).toBeVisible(LONG);
  const copy = await duplicate(page);
  await copy.getByRole("button", { name: en.carryOn }).click(LONG);
  letGo();
  for (const tab of [page, copy])
    await expect(tab.getByRole("link", { name: en.seeList })).toBeVisible({ timeout: 60_000 });
  expect(count(vendorId)).toBe(total);
});

test("another brand keeps its price, and a hidden item is shown only when told", async ({
  page,
  context,
}) => {
  const { vendorId, locationId } = await openStore(context);
  // Both are Zomi's, 1 L, in Postgres.
  seedProduct(vendorId, locationId, "Palm oil");
  seedProduct(vendorId, locationId, "Shea butter", { active: false });
  seedProduct(vendorId, locationId, "Black soap", { active: false });
  const before = productRows(vendorId, "Palm oil");
  await page.goto("/en/catalogue/import");
  const rows = [
    ...["Name,Size,Brand,Price", "Palm oil,1 L,Praise,15.99"],
    ...["Shea butter,1 L,Zomi,12.99", "Black soap,1 L,Zomi,13.49"],
  ];
  await check(page, "en", rows.join("\n"));
  await page.getByRole("button", { name: fill(en.showAgainName, { name: "Shea butter" }) }).click();
  await publish(page, "en", 3);
  await expect(page.getByRole("heading", { name: countText("en", "done", 2) })).toBeVisible(LONG);
  expect(productRows(vendorId, "Palm oil")).toEqual(before);
  expect(productRows(vendorId, "Shea butter")).toMatchObject([
    { active: true, price_cents: 1299, stock_qty: 12, brand: "Zomi" },
  ]);
  expect(productRows(vendorId, "Black soap")).toMatchObject([
    { active: false, price_cents: 1349, stock_qty: 12 },
  ]);
  await page.getByRole("button", { name: en.leftGo }).click();
  await expect(page.getByText(/from Zomi, at \$12\.99/)).toBeVisible(LONG);
  await page.getByRole("button", { name: en.itsSame }).click();
  await publish(page, "en", 1);
  await expect(page.getByRole("heading", { name: countText("en", "done", 3) })).toBeVisible(LONG);
  expect(productRows(vendorId, "Palm oil")).toMatchObject([{ price_cents: 1599, brand: "Zomi" }]);
});

test("a file is for one location, and is compared with that one's items", async ({
  page,
  context,
}) => {
  const { vendorId, locationId } = await openStore(context);
  const second = seedLocation(vendorId);
  seedProduct(vendorId, locationId, "Item 0", { priceCents: 500 });
  await page.goto("/en/catalogue/import");
  await expect(page.getByRole("heading", { name: en.fileTitle })).toBeVisible(LONG);
  await chooseFile(page, "items.csv", list(1));
  const place = page.getByRole("combobox", { name: CATALOGUE_TEXT.en.location });
  await place.click(LONG);
  const options = page.getByRole("option");
  await expect(options).toHaveCount(2);
  const other = options.filter({ hasNotText: (await place.textContent()) ?? "" });
  await other.click();
  await page.getByRole("radio", { name: CATALOGUE_TEXT.en.tax_general }).check();
  await page.getByRole("button", { name: en.toCheck }).click();
  await publish(page, "en", 1);
  await expect(page.getByRole("heading", { name: countText("en", "done", 1) })).toBeVisible(LONG);
  expect(
    productRows(vendorId, "Item 0")
      .map((row) => row["location_id"])
      .sort(),
  ).toEqual([locationId, second].sort());
});

test("staff are told who adds items, and the service refuses them", async ({ page, context }) => {
  const owner = await seedVendorPerson({ storeName: "Corner Market" });
  const staff = await seedTeamMember(owner.vendorId, "staff", [owner.locationId ?? ""]);
  await signedIn(context, staff);
  await page.goto("/en/catalogue");
  await expect(page.getByText(CATALOGUE_TEXT.en.staffNote)).toBeVisible(LONG);
  await expect(page.getByRole("link", { name: en.title })).toHaveCount(0);
  await page.goto("/en/catalogue/import");
  await expect(page.getByRole("heading", { name: en.staffTitle })).toBeVisible(LONG);
  const status = await page.evaluate(async (locationId) => {
    const res = await fetch("/api/catalogue-quotes-service/bulkUpload", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ...{ locationId, format: "csv", idempotencyKey: crypto.randomUUID() },
        contentBase64: btoa("name,category,priceCents,taxCategory,inStock\nx,other,1,general,true"),
      }),
    });
    return res.status;
  }, owner.locationId);
  expect(status).toBe(403);
  expect(count(owner.vendorId)).toBe(0);
});
