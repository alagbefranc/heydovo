import { type BrowserContext, type Page, expect, test } from "@playwright/test";

import { chooseFile } from "../e2e/fake-store";
import { expectAccessible, expectNoBlue, expectNoCspViolations, watchCsp } from "../e2e/helpers";
import { CATALOGUE_TEXT } from "../src/lib/catalogue-i18n";
import { type Lang, fill } from "../src/lib/i18n";
import { PUBLISH_ITEMS } from "../src/lib/import-draft";
import { IMPORT_TEXT, countText, partText } from "../src/lib/import-i18n";
import { MAX_ROWS_BYTES } from "../src/lib/import-limits";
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
 * catalogue-quotes-service into Postgres, as drafts and then as products; the same file again, which
 * changes prices and nothing else; answers lost on the way, the page left half-way, two devices on
 * one list and two lists at the same moment, without a double; a list thrown away; a second
 * location; and staff and another store, who are refused. The page's own steps, and the words that
 * hold an item back (the service's list is empty until the owner has one), are in
 * e2e/import.spec.ts.
 */
test.skip(process.env["E2E_REAL_SKIP"] !== undefined, process.env["E2E_REAL_SKIP"] ?? "");

test.beforeEach(async ({ context }, info) => {
  await asOwnClient(context, info.testId);
});

const LONG = { timeout: 30_000 };
const PUBLISH = "**/api/catalogue-quotes-service/publishImport";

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
/** Every item of a list is there, once. */
const expectOnce = (vendorId: string, total: number): void => {
  expect(count(vendorId)).toBe(total);
  expect(
    sql(`select count(distinct name) from catalogue.products where vendor_id = '${vendorId}';`),
  ).toContain(String(total));
};
/** The store's lists: how each stands, and how many of its items are where. */
const lists = (vendorId: string): string[] =>
  sql(
    `select i.status || ' ' || coalesce(
       (select string_agg(state || ' ' || n, ', ' order by state) from
         (select state, count(*) as n from catalogue.import_items where import_id = i.id
          group by state) as s), 'empty')
     from catalogue.imports as i where i.vendor_id = '${vendorId}' order by i.created_at;`,
  )
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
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
    // Nothing is on the store's list yet, only among its drafts.
    expect(count(vendorId)).toBe(0);
    expect(lists(vendorId)).toEqual(["ready needs_fix 1, ready 1"]);
    // A price that looks high is the store's to say.
    const dear = fill(t.priceRightName, { name: lang === "en" ? "Yam" : "Igname" });
    await page.getByRole("button", { name: dear }).click();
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
    expect(lists(vendorId)).toEqual(["published published 2", "published published 1"]);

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

test("a file of long descriptions goes in calls as large as the gateway takes", async ({
  page,
  context,
}) => {
  const { vendorId } = await openStore(context);
  const sizes: number[] = [];
  page.on("request", (request) => {
    if (request.url().endsWith("/addImportRows")) sizes.push(request.postDataBuffer()?.length ?? 0);
  });
  await page.goto("/en/catalogue/import");
  // A letter of three bytes, 4,500 of them an item: 100 items are more than one call holds.
  const long = "\u1eb9".repeat(4_500);
  const rows = Array.from({ length: 100 }, (_, i) => `Item ${String(i)},5.00,${long}`);
  await check(page, "en", ["Name,Price,Description", ...rows].join("\n"));
  expect(sizes).toHaveLength(2);
  expect(sizes[0]).toBeGreaterThan(1_100_000);
  expect(sizes[0]).toBeLessThanOrEqual(MAX_ROWS_BYTES);
  expect(lists(vendorId)).toEqual(["ready needs_fix 100"]);
});

test("answers that are lost, and a page left half-way, never add an item twice", async ({
  page,
  context,
}) => {
  const total = PUBLISH_ITEMS + 5;
  const { vendorId } = await openStore(context);
  await page.goto("/en/catalogue/import");
  await check(page, "en", list(total));
  // Each call lands, and nothing comes back.
  await page.route(PUBLISH, async (route) => {
    await route.fetch();
    await route.abort();
  });
  await publish(page, "en", total);
  await expect(
    page.getByRole("heading", { name: partText("en", "pausedTitle", 0, total) }),
  ).toBeVisible(LONG);
  expect(count(vendorId)).toBe(PUBLISH_ITEMS);

  await page.unroute(PUBLISH);
  await page.reload();
  await publish(page, "en", 5);
  await expect(page.getByRole("heading", { name: countText("en", "done", 5) })).toBeVisible(LONG);
  expectOnce(vendorId, total);
  expect(lists(vendorId)).toEqual([`published published ${String(total)}`]);
});

test("a list begun on one device is carried on with on another, and two at once add it once", async ({
  page,
  context,
  browser,
}, info) => {
  const total = PUBLISH_ITEMS + 5;
  const owner = await seedVendorPerson({ storeName: "Corner Market" });
  seedHours(owner.locationId ?? "");
  await signedIn(context, owner);
  const phone = await browser.newContext();
  await asOwnClient(phone, `${info.testId}-phone`);
  await signedIn(phone, owner);
  const other = await phone.newPage();
  await page.goto("/en/catalogue/import");
  await check(page, "en", `${list(total)}\nPalm oil,market price`);
  await other.goto("/en/catalogue/import");
  await other.getByRole("button", { name: /^Carry on/ }).click(LONG);
  // Settled there, then published on both at the same moment.
  const needs = other.getByRole("region", { name: en.needsTitle });
  await needs.getByRole("textbox").fill("9.50");
  await needs.getByRole("button", { name: en.done }).click();
  await expect(needs.getByText(en.needsDone)).toBeVisible(LONG);
  await Promise.all([publish(page, "en", total), publish(other, "en", total + 1)]);
  for (const device of [page, other])
    await expect(
      device.getByRole("heading", { name: /items are saved$/ }).or(device.getByText(en.changed)),
    ).toBeVisible({ timeout: 60_000 });
  expect(productRows(owner.vendorId, "Palm oil")).toMatchObject([{ price_cents: 950 }]);
  expectOnce(owner.vendorId, total + 1);
  await phone.close();
});

test("two lists with the same items, published at the same moment, add each item once", async ({
  page,
  context,
}) => {
  const { vendorId } = await openStore(context);
  const other = await context.newPage();
  const total = PUBLISH_ITEMS + 5;
  for (const [tab, n] of [
    [page, total],
    [other, total + 1],
  ] as const) {
    await tab.goto("/en/catalogue/import");
    await check(tab, "en", list(n));
  }
  expect(lists(vendorId)).toEqual([
    `ready ready ${String(total)}`,
    `ready ready ${String(total + 1)}`,
  ]);
  await Promise.all([publish(page, "en", total), publish(other, "en", total + 1)]);
  const isOver = /items? (?:is|are) saved$|^Nothing new was saved$/;
  for (const tab of [page, other])
    await expect(
      tab.getByRole("heading", { name: isOver }).or(tab.getByText(en.changed)),
    ).toBeVisible({ timeout: 60_000 });
  // One that found the other's items first is shown them, and does what is left.
  for (const tab of [page, other]) {
    const left = tab.getByRole("button", { name: /^(?:Publish \d+ items?|Finish this list)$/ });
    if (!(await left.isVisible())) continue;
    await left.click();
    await expect(tab.getByRole("heading", { name: isOver })).toBeVisible({ timeout: 60_000 });
  }
  expectOnce(vendorId, total + 1);
});

test("a list thrown away is gone, and another store never sees one", async ({
  page,
  context,
  browser,
}, info) => {
  const { vendorId } = await openStore(context);
  await page.goto("/en/catalogue/import");
  await check(page, "en", list(3));
  const stranger = await browser.newContext();
  await asOwnClient(stranger, `${info.testId}-stranger`);
  await openStore(stranger);
  const theirs = await stranger.newPage();
  await theirs.goto(page.url());
  // The service's "not found" reaches the page as such, or as an outage where Wrangler loses it.
  const failed = theirs.getByRole("heading", { name: CATALOGUE_TEXT.en.failedTitle });
  await expect(theirs.getByText(en.gone).or(failed).first()).toBeVisible(LONG);
  await expect(theirs.getByText(/^Item \d/)).toHaveCount(0);
  await stranger.close();

  await page.getByRole("button", { name: en.throwThis }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: en.throwYes }).click();
  await expect(page.getByText(en.thrown)).toBeVisible(LONG);
  await expect(page.getByRole("heading", { name: en.openTitle })).toHaveCount(0);
  expect(lists(vendorId)).toEqual(["discarded empty"]);
  expect(count(vendorId)).toBe(0);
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
  // Another brand than the list's is asked about, not written over it.
  await expect(page.getByText(/from Zomi, at \$12\.99/)).toBeVisible(LONG);
  await page.getByRole("button", { name: fill(en.showAgainName, { name: "Shea butter" }) }).click();
  await publish(page, "en", 2);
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
  await expect(page.getByRole("heading", { name: countText("en", "done", 1) })).toBeVisible(LONG);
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
  const statuses = await page.evaluate(async (locationId) => {
    const call = async (method: string, body: object): Promise<number> => {
      const res = await fetch(`/api/catalogue-quotes-service/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return res.status;
    };
    return [
      await call("startImport", {
        ...{ locationId, source: "csv", fileHash: "a".repeat(64) },
        defaults: { kind: "product", category: "groceries", taxCategory: "grocery" },
        idempotencyKey: crypto.randomUUID(),
      }),
      await call("listImports", { page: { limit: 50 } }),
    ];
  }, owner.locationId);
  expect(statuses).toEqual([403, 403]);
  expect(lists(owner.vendorId)).toEqual([]);
  expect(count(owner.vendorId)).toBe(0);
});
