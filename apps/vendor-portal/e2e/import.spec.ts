import { type Locator, type Page, expect, test } from "@playwright/test";

import { CATALOGUE_TEXT } from "../src/lib/catalogue-i18n";
import { type Lang, fill } from "../src/lib/i18n";
import { IMPORT_TEXT, countText, partText, problemText } from "../src/lib/import-i18n";
import { ADD_ROWS } from "../src/lib/import-publish";
import { money } from "../src/lib/orders";
import { LOST, idOf, no } from "../test/fake-catalogue";
import { xlsx, zip } from "../test/xlsx";
import { chooseFile, duplicate, fakeStore } from "./fake-store";
import { expectAccessible, expectNoBlue, expectNoCspViolations, pick, watchCsp } from "./helpers";

/**
 * "Add many at once" with the store's service played by this suite, so its answers can be lost,
 * refused and late: a till's file from its columns to the list, in both languages, with axe, CSP,
 * no blue and the screen's width at every step; what a store reads when a file is not one; and
 * carrying on after the connection went, without doubles. Against the real services:
 * e2e-real/import.spec.ts. With E2E_SHOTS_DIR, a folder outside the repository, it photographs
 * each step.
 */
const dir = process.env["E2E_SHOTS_DIR"];
if (dir !== undefined) test.use({ deviceScaleFactor: 2 });

async function shot(page: Page, name: string): Promise<void> {
  if (dir === undefined) return;
  await page.waitForFunction(() =>
    document.getAnimations().every((a) => a.playState !== "running"),
  );
  // As tall as the page, so what sticks to the bottom of the screen is at the bottom of the picture.
  const size = page.viewportSize() ?? { width: 390, height: 844 };
  const height = await page.evaluate(() => document.documentElement.scrollHeight);
  await page.setViewportSize({ width: size.width, height: Math.max(size.height, height) });
  await page.screenshot({ path: `${dir}/${name}-${test.info().project.name}.png` });
  await page.setViewportSize(size);
}

/** A till's export: columns nobody needs, a price nobody can read, a row without a name. */
const TILL = [
  "Token,Item Name,Variation Name,SKU,Description,Category,Price,Tax - HST (13%)",
  'A1,Basmati rice,10 lb,RICE10,"Long grain, aged two years.",Pantry,$24.99,N',
  "A2,Yam,,YAM,Sold by the piece.,Produce,market price,N",
  "A3,,500 ml,,,Drinks,$3.49,Y",
  "A4,Palm oil,1 L,OIL1,Cold pressed.,Pantry,$13.99,N",
  "A5,Palm oil,1 L,OIL1B,,Pantry,$14.49,N",
  "A6,=Rice cakes,200 g,CAKE,,Snacks,$4.25,Y",
  "A7,Ginger beer,,GB,,Drinks,$2.99,Y",
  "A8,Plantain chips,150 g,CHIP,,Snacks,$3.99,Y",
  "A9,Suya spice,100 g,SUYA,,Pantry,$6.49,N",
  'A10,Egusi,1 lb,EGU,"Ground melon seed.",Pantry,"$1,012.50",N',
].join("\r\n");
/** The same from a French till: semicolons, decimal commas, and accents as Windows wrote them. */
const CAISSE = Buffer.from(
  TILL.replace("Item Name,Variation Name", "Nom de l'article,Format")
    .replace(",Price,", ",Prix,")
    .replaceAll(/"\$1,012\.50"/g, "1 012#50 $")
    .replaceAll(/\$(\d+)\.(\d\d)/g, "$1#$2 $")
    .replaceAll(/"([^"]*)"/g, (_, text: string) => text.replaceAll(",", ""))
    .replaceAll(",", ";")
    .replaceAll("#", ",")
    .replace("Ginger beer", "Bière de gingembre")
    .replace("Yam;", "Igname;")
    .replace("market price", "selon arrivage"),
  "latin1",
);
const HELD = [
  { name: "Suya spice", sizeLabel: "100 g", priceCents: 649 },
  { name: "Plantain chips", sizeLabel: "150 g", priceCents: 349, inStock: false },
  { name: "Ginger beer", sizeLabel: "355 ml", priceCents: 275 },
  { name: "Bière de gingembre", sizeLabel: "355 ml", priceCents: 275 },
];

const LONG = { timeout: 30_000 };
const row = (page: Page | Locator, name: string): Locator =>
  page.getByRole("listitem").filter({ hasText: name });
const heading = (page: Page, name: string): Locator => page.getByRole("heading", { name });
const expectNoSidewaysScroll = async (page: Page): Promise<void> => {
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
  ).toBeLessThanOrEqual(0);
};
const press = (page: Page | Locator, name: string): Promise<void> =>
  page.getByRole("button", { name, exact: true }).click();

const list = (n: number, from = 1): string =>
  ["Name,Price", ...Array.from({ length: n }, (_, i) => `Item ${String(i + from)},5.00`)].join(
    "\n",
  );
/** The columns are right as they were matched; say the tax and go on to the check. */
async function toCheck(page: Page, lang: Lang = "en"): Promise<void> {
  await page.getByRole("radio", { name: CATALOGUE_TEXT[lang].tax_grocery }).check();
  await press(page, IMPORT_TEXT[lang].toCheck);
  await expect(heading(page, IMPORT_TEXT[lang].checkTitle)).toBeVisible(LONG);
}

for (const lang of ["en", "fr"] as const satisfies readonly Lang[]) {
  const t = IMPORT_TEXT[lang];
  const c = CATALOGUE_TEXT[lang];

  test(`a till's file goes from its columns to the store's list (${lang})`, async ({
    page,
    context,
  }) => {
    const csp = await watchCsp(page);
    const checks = async (): Promise<void> => {
      await expectAccessible(page);
      await expectNoBlue(page);
      await expectNoCspViolations(page, csp);
      await expectNoSidewaysScroll(page);
    };
    const fake = await fakeStore(context, { rows: HELD });
    const yam = lang === "en" ? "Yam" : "Igname";
    const beer = lang === "en" ? "Ginger beer" : "Bière de gingembre";

    await page.goto(`/${lang}/catalogue`);
    await expect(page.getByRole("link", { name: t.title })).toBeVisible(LONG);
    await shot(page, `0-list-${lang}`);
    await page.getByRole("link", { name: t.title }).click();
    await expect(heading(page, t.fileTitle)).toBeVisible(LONG);
    await expect(page.getByText(t.fileOther)).toBeVisible();
    await checks();
    await shot(page, `1-file-${lang}`);

    // 1. The file, and what we made of its columns.
    await chooseFile(page, "items.csv", lang === "en" ? TILL : CAISSE);
    await expect(heading(page, t.matchTitle)).toBeFocused(LONG);
    await expect(page.getByText(countText(lang, "match", 10))).toBeVisible();
    const column = (name: string): Locator =>
      page.getByRole("combobox", { name: fill(t.columnIs, { column: name }) });
    await expect(column(lang === "en" ? "Item Name" : "Nom de l'article")).toContainText(
      t.field_name,
    );
    await expect(column(lang === "en" ? "Price" : "Prix")).toContainText(t.field_price);
    await expect(column(lang === "en" ? "Variation Name" : "Format")).toContainText(t.field_size);
    // Three of its rows, under each column.
    await expect(row(page, "Item Name").or(row(page, "Nom de l'article")).first()).toContainText(
      "Basmati rice",
    );
    // A grocer sells both taxed and untaxed food: nothing is chosen for the store.
    await expect(page.getByRole("radio", { checked: true })).toHaveCount(0);
    await shot(page, `2-columns-${lang}`);
    await press(page, t.toCheck);
    await expect(page.getByText(c.errTax).first()).toBeVisible();
    await checks();
    await shot(page, `2-columns-tax-${lang}`);

    // 2. What needs the store comes first, each with why.
    await toCheck(page, lang);
    await expect(heading(page, t.checkTitle)).toBeFocused();
    const needs = page.getByRole("region", { name: t.needsTitle });
    await expect(needs.getByText(countText(lang, "cleaned", 1))).toHaveCount(0);
    await expect(page.getByText(countText(lang, "cleaned", 1))).toBeVisible();
    // Which one it was, and what it said.
    await expect(page.getByText(fill(t.cleanedWas, { was: "=Rice cakes" }))).toBeVisible();
    await expect(row(needs, yam)).toContainText(lang === "en" ? "market price" : "selon arrivage");
    await expect(row(needs, fill(t.row, { n: "4" }))).toContainText(t.p_name);
    await expect(row(needs, "Palm oil")).toHaveCount(2);
    await expect(row(needs, beer)).toContainText(
      problemText(lang, { kind: "alike", size: "355 ml", ids: [] }, { name: beer, said: "" }),
    );
    const ready = page.getByRole("region", { name: t.readyTitle });
    // The changed price first, with the one it had; the sign is off the front of the other.
    await expect(ready.getByRole("listitem").first()).toContainText("Plantain chips");
    await expect(ready.getByRole("listitem").first()).toContainText(t.newPrice);
    await expect(row(ready, "Rice cakes")).not.toContainText("=");
    await expect(row(ready, "Egusi")).toContainText(lang === "en" ? "$1,012.50" : /1.012,50.\$/);
    await expect(page.getByRole("button", { name: `${t.sameTitle} (1)` })).toBeVisible();
    await checks();
    await shot(page, `3-check-${lang}`);

    // 3. Settled with the keyboard alone: type, Enter, and the next one is under the fingers.
    const price = row(needs, yam).getByRole("textbox");
    await price.focus();
    await page.keyboard.press("Enter");
    await expect(row(needs, yam).getByText(c.errPrice).first()).toBeVisible();
    await page.keyboard.type(lang === "en" ? "7.5" : "7,5");
    await page.keyboard.press("Enter");
    await expect(row(needs, yam)).toContainText(t.readyBadge);
    const nameless = row(needs, fill(t.row, { n: "4" })).getByRole("textbox");
    await expect(nameless).toBeFocused();
    await page.keyboard.type("Zobo");
    await page.keyboard.press("Enter");
    await expect(row(needs, "Zobo")).toContainText(t.readyBadge);
    await expect(row(needs, "Palm oil").first().getByRole("textbox", { name: c.size })).toHaveValue(
      "1 L",
    );
    await row(needs, "Palm oil")
      .first()
      .getByRole("button", { name: /Palm oil/ })
      .click();
    await expect(row(needs, "Palm oil").first()).toContainText(t.outBadge);
    await expect(row(needs, "Palm oil").last()).toContainText(t.readyBadge);
    await press(row(needs, beer), t.itsNew);
    await expect(needs.getByText(t.needsDone)).toBeVisible();
    await expect(heading(page, t.needsTitle)).toBeFocused();

    // A ready one can be typed over where it stands too.
    await press(ready, fill(t.editName, { name: "Basmati rice" }));
    const form = ready.locator("form");
    await expect(form.getByRole("textbox", { name: t.field_name }).first()).toBeFocused();
    await form.getByRole("textbox", { name: c.size }).fill("20 lb");
    await checks();
    await shot(page, `3-check-edit-${lang}`);
    await press(form, t.done);
    await expect(row(ready, "Basmati rice")).toContainText("20 lb");
    await expect(
      row(ready, "Basmati rice").getByRole("button", {
        name: fill(t.editName, { name: "Basmati rice" }),
      }),
    ).toBeFocused();

    // 4. Saved, and told apart.
    await press(page, countText(lang, "publish", 8));
    await expect(heading(page, countText(lang, "done", 8))).toBeFocused(LONG);
    await checks();
    await shot(page, `5-done-${lang}`);
    expect(fake.rows).toHaveLength(HELD.length + 7);
    expect(fake.rows.filter(({ name }) => name === "Palm oil")).toMatchObject([
      { priceCents: 1449, sizeLabel: "1 L", taxCategory: "grocery" },
    ]);
    expect(fake.rows.filter(({ name }) => name === beer)).toHaveLength(2);
    expect(fake.rows.map(({ name }) => name).join()).not.toMatch(/[=+@]/);
    // Only its price: sold out is still sold out.
    expect(fake.rows.find(({ name }) => name === "Plantain chips")).toMatchObject({
      ...{ priceCents: 399, inStock: false },
    });

    // The same file again has nothing to add, and the till's columns are known by now.
    await press(page, t.another);
    await chooseFile(page, "items.csv", lang === "en" ? TILL : CAISSE);
    await toCheck(page, lang);
    await expect(row(page.getByRole("region", { name: t.readyTitle }), "Egusi")).toHaveCount(0);
  });
}

const en = IMPORT_TEXT.en;

test("a file that is not a list says what to do, and the next one is taken", async ({
  page,
  context,
}) => {
  await fakeStore(context);
  await page.goto("/en/catalogue/import");
  await expect(heading(page, en.fileTitle)).toBeVisible(LONG);
  const cases = [
    ["items.xls", Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1]), en.file_excel],
    ["menu.docx", Buffer.from(zip({ "word/document.xml": "<w/>" })), en.file_notCsv],
    ["items.pdf", "%PDF-1.7", en.file_notCsv],
    ["items.csv", "Name,Price\n", en.file_empty],
    ["items.csv", 'Name,Price\n"Rice,5\nYam,6\n', fill(en.file_quote, { row: "2" })],
    ["items.csv", list(2001), en.file_tooManyRows],
    ["items.csv", "x".repeat(3_000_001), en.file_tooBig],
  ] as const;
  for (const [name, bytes, text] of cases) {
    await chooseFile(page, name, bytes);
    await expect(page.getByText(text).first()).toBeVisible(LONG);
    if (name === "items.xls") await shot(page, "1-file-excel-en");
  }
  await expectAccessible(page);
  await chooseFile(page, "items.csv", list(1));
  await expect(heading(page, en.matchTitle)).toBeVisible(LONG);
});

for (const lang of ["en", "fr"] as const) {
  test(`${lang}: an Excel file is taken as it is: its sheets, and prices a formula worked out`, async ({
    page,
    context,
  }) => {
    const t = IMPORT_TEXT[lang];
    const csp = await watchCsp(page);
    const fake = await fakeStore(context);
    await page.goto(`/${lang}/catalogue/import`);
    const names = lang === "en" ? ["Item", "Price"] : ["Article", "Prix"];
    const long = Array.from({ length: 2_001 }, (_, i) => [`Item ${String(i)}`, 4]);
    const book = xlsx(
      { name: "Notes", rows: [["Call the supplier"], ["Before Friday"]] },
      { name: "2025", rows: [names, ["Jollof rice", 9]], isHidden: true },
      {
        name: "Menu",
        rows: {
          3: names,
          4: ["Jollof rice", { formula: "12.99*1.1", value: 14.289 }],
          6: ["Egusi soup", 15],
        },
      },
      { name: "Drinks", rows: [names, ["Ginger beer", 3.5]] },
      { name: "All", rows: [names, ...long] },
    );
    await chooseFile(page, "menu.xlsx", Buffer.from(book));
    await expect(heading(page, t.matchTitle)).toBeFocused(LONG);
    // The sheet with a name and a price, not the first one.
    const sheet = page.getByRole("combobox", { name: t.sheetLabel });
    await expect(sheet).toContainText("Menu");
    const box = await page.locator(".astryx-selector").filter({ has: sheet }).boundingBox();
    expect(box?.height).toBeGreaterThanOrEqual(48);
    await expect(page.getByText(countText(lang, "match", 2))).toBeVisible();
    await expectAccessible(page);
    await expectNoBlue(page);
    await expectNoSidewaysScroll(page);
    await shot(page, `2-sheets-${lang}`);

    const choose = (name: string): Promise<void> => pick(sheet, name);
    // The hidden one, last year's prices, is not offered.
    await sheet.click();
    await expect(page.getByRole("option")).toHaveText(["Notes", "Menu", "Drinks", "All"]);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("option")).toHaveCount(0);
    // Too long to take: it says so, and stays on the one before.
    await choose("All");
    await expect(page.getByRole("alert").filter({ hasText: t.file_tooManyRows })).toBeVisible();
    await expect(sheet).toContainText("Menu");
    await choose("Drinks");
    await expect(page.getByText(countText(lang, "match", 1))).toBeVisible();
    await expect(page.getByRole("alert").filter({ hasText: t.file_tooManyRows })).toHaveCount(0);
    await expect(sheet).toBeFocused();
    await choose("Menu");
    await toCheck(page, lang);
    const ready = page.getByRole("region", { name: t.readyTitle });
    await expect(row(ready, "Jollof rice")).toBeVisible();
    // Back, and another sheet with the same columns: its items are checked, not the first one's.
    await press(page, t.toColumns);
    await choose("Drinks");
    await toCheck(page, lang);
    await expect(row(ready, "Ginger beer")).toContainText(money(350, lang));
    await expect(page.getByText("Jollof rice")).toHaveCount(0);
    await press(page, t.toColumns);
    await choose("Menu");
    await toCheck(page, lang);
    await expect(page.getByText("Ginger beer")).toHaveCount(0);
    await expect(row(ready, "Jollof rice")).toContainText(money(1429, lang));
    await expect(row(ready, "Egusi soup")).toContainText(money(1500, lang));
    await press(page, countText(lang, "publish", 2));
    await expect(heading(page, countText(lang, "done", 2))).toBeVisible(LONG);
    expect(fake.rows.map(({ name, priceCents }) => [name, priceCents]).sort()).toEqual([
      ["Egusi soup", 1500],
      ["Jollof rice", 1429],
    ]);
    await expectNoCspViolations(page, csp);
  });
}

test("the columns wait for a name and a price, and one thing comes from one column", async ({
  page,
  context,
}) => {
  await fakeStore(context);
  await page.goto("/en/catalogue/import");
  await chooseFile(page, "items.csv", "Artikel,Bezeichnung,Betrag\nA-1,Reis,5.00\nA-2,Yams,6.00\n");
  await expect(heading(page, en.matchTitle)).toBeVisible(LONG);
  await press(page, en.toCheck);
  await expect(page.getByRole("alert").filter({ hasText: en.needName })).toContainText(
    en.needPrice,
  );
  const choose = async (column: string, what: string): Promise<void> => {
    await pick(page.getByRole("combobox", { name: fill(en.columnIs, { column }) }), what);
  };
  await choose("Artikel", en.field_name);
  await choose("Betrag", en.field_price);
  await choose("Bezeichnung", en.field_name);
  await expect(page.getByText(fill(en.moved, { column: "Artikel" }))).toBeVisible();
  await expectAccessible(page);
  await toCheck(page);
  await expect(row(page, "Reis")).toBeVisible();

  // The next file from this till is matched as the store left it, and nothing of an item is kept.
  const kept = await page.evaluate(() => JSON.stringify(window.localStorage));
  expect(kept).not.toMatch(/Reis|A-1|Bezeichnung/);
  await press(page, en.toColumns);
  await press(page, en.otherFile);
  await chooseFile(page, "items.csv", "Artikel,Bezeichnung,Betrag\nA-3,Bohnen,7.00\n");
  await expect(
    page.getByRole("combobox", { name: fill(en.columnIs, { column: "Bezeichnung" }) }),
  ).toContainText(en.field_name, LONG);
});

test("the connection goes half-way: what is saved is shown, and carrying on doubles nothing", async ({
  page,
  context,
}) => {
  const csp = await watchCsp(page);
  const total = ADD_ROWS * 2 + 10;
  const fake = await fakeStore(context);
  await page.goto("/en/catalogue/import");
  await chooseFile(page, "items.csv", list(total));
  await expect(heading(page, en.matchTitle)).toBeVisible(LONG);
  await toCheck(page);
  // The second batch lands, and its answer and everything after it is lost.
  fake.odd = (method, n) =>
    method === "bulkUpload" && n >= 2 ? (n === 2 ? "lost" : LOST) : undefined;
  await press(page, countText("en", "publish", total));
  await expect(page.getByText(partText("en", "savingCount", ADD_ROWS, total))).toBeVisible(LONG);
  await shot(page, "4-saving-en");
  await expect(page.getByText(en.savingBody, { exact: true })).toBeVisible();
  await expectAccessible(page);
  const paused = heading(page, partText("en", "pausedTitle", ADD_ROWS, total));
  await expect(paused).toBeFocused(LONG);
  await expect(paused).toBeInViewport();
  await expect(page.getByText(en.pausedUnsure)).toBeVisible();
  await expect(
    page.getByRole("button", { name: `${en.unsureTitle} (${String(ADD_ROWS)})` }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: `${en.unsavedTitle} (10)` })).toBeVisible();
  await expect(page.getByText(`Item ${String(ADD_ROWS * 2 + 1)}`, { exact: true })).toBeVisible();
  await expect(page.getByText(`Item ${String(ADD_ROWS + 1)}`, { exact: true })).toBeHidden();
  const saved = page.getByRole("button", { name: `${en.savedTitle} (${String(ADD_ROWS)})` });
  await expect(saved).toBeVisible();
  expect((await saved.boundingBox())?.height).toBeGreaterThanOrEqual(44);
  await expectAccessible(page);
  await expectNoBlue(page);
  await expectNoCspViolations(page, csp);
  await expectNoSidewaysScroll(page);
  await shot(page, "4-paused-en");

  await page.reload();
  await expect(paused).toBeVisible(LONG);
  await expect(page.getByText(en.pausedAway)).toBeVisible();
  fake.odd = () => undefined;
  await press(page, en.carryOn);
  await expect(heading(page, countText("en", "done", total))).toBeVisible(LONG);
  expect(fake.rows).toHaveLength(total);
  expect(new Set(fake.rows.map(({ name }) => name)).size).toBe(total);
  // Nothing of the list stays in the tab.
  expect(await page.evaluate(() => window.sessionStorage.length)).toBe(0);
});

/** Holds this tab's saving back until it is let go. */
async function holdSaving(page: Page): Promise<() => void> {
  let letGo = (): void => undefined;
  const isFree = new Promise<void>((resolve) => {
    letGo = resolve;
  });
  await page.route("**/bulkUpload", async (route) => {
    await isFree;
    await route.fallback();
  });
  return letGo;
}

test("two tabs with one list: the second waits for the first, and nothing is there twice", async ({
  page,
  context,
}) => {
  const total = ADD_ROWS * 2 + 10;
  const fake = await fakeStore(context);
  await page.goto("/en/catalogue/import");
  await chooseFile(page, "items.csv", list(total));
  await expect(heading(page, en.matchTitle)).toBeVisible(LONG);
  await toCheck(page);
  const letGo = await holdSaving(page);
  await press(page, countText("en", "publish", total));
  await expect(heading(page, en.savingTitle)).toBeVisible(LONG);

  const copy = await duplicate(page);
  await expect(copy.getByText(en.pausedAway)).toBeVisible(LONG);
  await press(copy, en.carryOn);
  await expect(copy.getByText(en.pausedBusy)).toBeVisible(LONG);
  await expectAccessible(copy);
  await shot(copy, "4-paused-busy-en");
  expect(fake.writes()).toHaveLength(0);

  letGo();
  await expect(heading(page, countText("en", "done", total))).toBeVisible(LONG);
  await press(copy, en.carryOn);
  await expect(copy.getByText(en.doneSame).or(copy.getByText(en.doneAdded)).first()).toBeVisible(
    LONG,
  );
  expect(fake.rows).toHaveLength(total);
  expect(new Set(fake.rows.map(({ name }) => name)).size).toBe(total);
});

test("a copied tab in a browser without locks sends the same batches, which land once", async ({
  page,
  context,
}) => {
  const total = ADD_ROWS + 10;
  await context.addInitScript(() => {
    Object.defineProperty(Navigator.prototype, "locks", { get: () => undefined });
  });
  const fake = await fakeStore(context);
  await page.goto("/en/catalogue/import");
  await chooseFile(page, "items.csv", list(total));
  await expect(heading(page, en.matchTitle)).toBeVisible(LONG);
  await toCheck(page);
  const letGo = await holdSaving(page);
  await press(page, countText("en", "publish", total));
  await expect(heading(page, en.savingTitle)).toBeVisible(LONG);
  const copy = await duplicate(page);
  await press(copy, en.carryOn);
  letGo();
  for (const tab of [page, copy])
    await expect(
      tab.getByRole("heading", { name: /^\d+ items are saved$|^Nothing new/ }),
    ).toBeVisible(LONG);
  expect(fake.rows).toHaveLength(total);
});

test("a browser with no room for the list says so before anything is sent", async ({
  page,
  context,
}) => {
  const fake = await fakeStore(context);
  await page.goto("/en/catalogue/import");
  await chooseFile(page, "items.csv", list(3));
  await toCheck(page);
  await page.evaluate(() => {
    Storage.prototype.setItem = () => {
      throw new DOMException("full", "QuotaExceededError");
    };
  });
  await press(page, "Publish 3 items");
  await expect(heading(page, partText("en", "pausedTitle", 0, 3))).toBeFocused(LONG);
  await expect(page.getByRole("alert").getByText(en.pausedFull)).toBeVisible();
  await expect(page.getByRole("button", { name: en.carryOn })).toHaveCount(0);
  await expectAccessible(page);
  await shot(page, "4-paused-full-en");
  expect(fake.writes()).toHaveLength(0);
});

test("a session that ends takes the list with it, wherever it ends", async ({ page, context }) => {
  const fake = await fakeStore(context);
  const kept = (): Promise<string> =>
    page.evaluate(() => JSON.stringify(Object.entries(window.sessionStorage)));
  await page.goto("/en/catalogue/import");
  await chooseFile(page, "items.csv", list(2));
  await toCheck(page);
  expect(await kept()).toContain("Item 1");
  fake.odd = (method) => (method === "bulkUpload" ? no(401, "UNAUTHENTICATED") : undefined);
  await press(page, "Publish 2 items");
  await expect(page).not.toHaveURL(/import/, LONG);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible(LONG);
  expect(await kept()).not.toContain("Item 1");

  // On another page, or after hours away: the way back in is the sign-in page.
  await page.goto("/en/catalogue/import");
  await chooseFile(page, "items.csv", list(2));
  await toCheck(page);
  expect(await kept()).toContain("Item 1");
  await context.clearCookies();
  await page.goto("/en/catalogue");
  await expect(page).toHaveURL(/\/sign-in/, LONG);
  await expect.poll(kept).not.toContain("Item 1");
});

for (const lang of ["en", "fr"] as const satisfies readonly Lang[]) {
  const t = IMPORT_TEXT[lang];

  test(`another brand and a hidden item are the store's to say (${lang})`, async ({
    page,
    context,
  }) => {
    const fake = await fakeStore(context, {
      rows: [
        { name: "Basmati rice", sizeLabel: "10 lb", priceCents: 1499, brand: "Tilda" },
        { name: "Palm oil", sizeLabel: "1 L", priceCents: 1299, brand: "Zomi" },
        { name: "Malt drink", priceCents: 299, active: false },
        { name: "Dried hibiscus", priceCents: 650, active: false },
        { name: "Cassava flakes", priceCents: 899, active: false },
      ],
    });
    await page.goto(`/${lang}/catalogue/import`);
    const rows = [
      ...["Name,Size,Brand,Price", "Basmati rice,10 lb,Tilda,15.99"],
      ...["Basmati rice,10 lb,Royal,14.99", "Palm oil,1 L,Praise,11.99"],
      ...["Malt drink,,,3.29", "Dried hibiscus,,,6.50", "Cassava flakes,,,8.99"],
    ];
    await chooseFile(page, "items.csv", rows.join("\n"));
    await toCheck(page, lang);

    // Two brands of one name and size: which of them the list has is asked, and answers for both.
    const needs = page.getByRole("region", { name: t.needsTitle });
    await expect(row(needs, "Basmati rice")).toHaveCount(2);
    await expect(row(needs, "Basmati rice").first()).toContainText("Tilda");
    // A hidden one says so, with its new price, and stays hidden until told.
    const hidden = page.getByRole("region", { name: t.hiddenTitle });
    await expect(hidden.getByRole("listitem")).toHaveCount(3);
    await expect(row(hidden, "Malt drink")).toContainText(t.newPrice);
    await expectAccessible(page);
    await expectNoSidewaysScroll(page);
    await shot(page, `3-check-asks-${lang}`);
    await press(row(needs, "Basmati rice").first(), t.itsSame);
    await expect(needs.getByText(t.needsDone)).toBeVisible();
    await expect(row(needs, "Basmati rice").last()).toContainText(t.readyBadge);
    await press(hidden, fill(t.showAgainName, { name: "Dried hibiscus" }));
    const ready = page.getByRole("region", { name: t.readyTitle });
    await expect(row(ready, "Dried hibiscus")).toContainText(t.shownBadge);
    await expect(hidden.getByRole("listitem")).toHaveCount(2);
    await expect(hidden.getByRole("button").first()).toBeFocused();

    // The two of Basmati, Palm oil's price, the malt drink's, and the hibiscus.
    await press(page, countText(lang, "publish", 5));
    await expect(heading(page, countText(lang, "done", 4))).toBeVisible(LONG);
    await expect(page.getByText(countText(lang, "left", 1))).toBeVisible();
    await expectAccessible(page);
    await shot(page, `5-done-shown-${lang}`);
    expect(fake.rows.map(({ name, priceCents, active }) => [name, priceCents, active])).toEqual([
      ["Basmati rice", 1599, true],
      // Another brand's price was not put on it.
      ["Palm oil", 1299, true],
      ["Malt drink", 329, false],
      ["Dried hibiscus", 650, true],
      ["Cassava flakes", 899, false],
      ["Basmati rice", 1499, true],
    ]);

    await press(page, t.leftGo);
    await expect(row(needs, "Palm oil")).toContainText("Zomi", LONG);
    await expect(row(needs, "Palm oil")).toContainText("Praise");
    await expectAccessible(page);
    await press(row(needs, "Palm oil"), t.itsNew);
    await press(page, countText(lang, "publish", 1));
    await expect(heading(page, countText(lang, "done", 5))).toBeVisible(LONG);
    expect(fake.rows.filter(({ name }) => name === "Palm oil")).toMatchObject([
      { brand: "Zomi", priceCents: 1299 },
      { brand: "Praise", priceCents: 1199 },
    ]);
  });
}

test("prices that may be cents are asked about, and a first row can be an item", async ({
  page,
  context,
}) => {
  const csp = await watchCsp(page);
  const fake = await fakeStore(context);
  const about = "long grain ".repeat(400);
  await page.goto("/en/catalogue/import");
  await chooseFile(
    page,
    "items.csv",
    `Yam,market price,"${about}"\nBasmati rice,1299,"${about}"\nPalm oil,499,Red\nMillet,349,Whole\n`,
  );
  await expect(heading(page, en.matchTitle)).toBeVisible(LONG);
  const first = page.getByRole("checkbox", { name: fill(en.firstItem, { n: "1" }) });
  await first.check();
  await expect(page.getByText(countText("en", "match", 4))).toBeVisible();
  // A long cell is cut short, not spread over the page.
  await expect(page.getByText(/^long grain .{1,80}…$/).first()).toBeVisible();
  expect((await page.locator(".vp-imp").textContent())?.length).toBeLessThan(4000);
  const choose = async (n: number, what: string): Promise<void> => {
    const column = fill(en.column, { n: String(n) });
    await pick(page.getByRole("combobox", { name: fill(en.columnIs, { column }) }), what);
  };
  await choose(1, en.field_name);
  await choose(2, en.field_price);
  await shot(page, "2-columns-first-en");
  await page.getByRole("radio", { name: CATALOGUE_TEXT.en.tax_grocery }).check();
  await press(page, en.toCheck);

  // The question comes to the store, and waits for its answer.
  await expect(page.getByRole("radio", { name: en.dollars })).toBeFocused(LONG);
  await press(page, en.toCheck);
  await expect(page.getByText(en.needCents).first()).toBeVisible();
  await expectAccessible(page);
  await expectNoBlue(page);
  await expectNoCspViolations(page, csp);
  await expectNoSidewaysScroll(page);
  await shot(page, "2-columns-cents-en");
  await page.getByRole("radio", { name: en.cents }).check();
  await press(page, en.toCheck);
  await expect(heading(page, en.checkTitle)).toBeVisible(LONG);
  await expect(row(page.getByRole("region", { name: en.needsTitle }), "Yam")).toContainText(
    "market price",
  );
  await press(page, "Publish 3 items");
  await expect(heading(page, "3 items are saved")).toBeVisible(LONG);
  expect(fake.rows.map(({ priceCents }) => priceCents)).toEqual([1299, 499, 349]);
});

test("one the service will not take is named, and the others are saved without it", async ({
  page,
  context,
}) => {
  const fake = await fakeStore(context);
  await page.goto("/en/catalogue/import");
  await chooseFile(page, "items.csv", "Name,Price\nRice,5\nrefused,6\nYam,7\n");
  await expect(heading(page, en.matchTitle)).toBeVisible(LONG);
  await toCheck(page);
  await press(page, "Publish 3 items");
  await expect(heading(page, "2 items are saved")).toBeVisible(LONG);
  await expect(page.getByText("1 item still needs you")).toBeVisible();
  await shot(page, "5-done-left-en");
  await press(page, en.leftGo);
  const needs = page.getByRole("region", { name: en.needsTitle });
  await expect(row(needs, "refused")).toContainText(en.p_refused, LONG);
  await row(needs, "refused").getByRole("textbox", { name: en.field_name }).fill("Oil");
  await press(row(needs, "refused"), en.done);
  await press(page, "Publish 1 item");
  await expect(heading(page, "3 items are saved")).toBeVisible(LONG);
  expect(fake.rows.map(({ name }) => name)).toEqual(["Rice", "Yam", "Oil"]);
});

test("the store's own refusals read plainly", async ({ page, context }) => {
  const other = { locationId: idOf(900), address: { line1: "9 King St", city: "Ottawa" } };
  const fake = await fakeStore(context, {
    rows: [{ name: "Tea", locationId: other.locationId }],
    locations: [
      { locationId: idOf(901), address: { line1: "12 Main St", city: "Toronto" } },
      other,
    ],
  });
  await page.goto("/en/catalogue/import");
  await chooseFile(page, "items.csv", list(3));
  // A manager's list starts where its first item is, not at the store's first address.
  const place = page.getByRole("combobox", { name: CATALOGUE_TEXT.en.location });
  await expect(place).toContainText("9 King St", LONG);
  fake.odd = () => no(404, "NOT_FOUND");
  await page.getByRole("radio", { name: CATALOGUE_TEXT.en.tax_general }).check();
  await press(page, en.toCheck);
  await expect(page.getByRole("alert").getByText(CATALOGUE_TEXT.en.err_location)).toBeVisible(LONG);
  fake.odd = (method) => (method === "bulkUpload" ? no(403, "FORBIDDEN") : undefined);
  await press(page, en.toCheck);
  await press(page, "Publish 3 items");
  await expect(heading(page, partText("en", "pausedTitle", 0, 3))).toBeVisible(LONG);
  await expect(page.getByText(CATALOGUE_TEXT.en.err_FORBIDDEN)).toBeVisible();
  expect(fake.rows).toHaveLength(1);
});

test("staff and service vendors have no way in, and are told why", async ({ browser }) => {
  for (const [options, title] of [
    [{ isStaff: true }, en.staffTitle],
    [{ kind: "service" }, CATALOGUE_TEXT.en.soonTitle],
  ] as const) {
    const context = await browser.newContext();
    await fakeStore(context, options);
    const page = await context.newPage();
    await page.goto("/en/catalogue");
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible(LONG);
    await expect(page.getByRole("link", { name: en.title })).toHaveCount(0);
    await page.goto("/en/catalogue/import");
    await expect(heading(page, title)).toBeVisible(LONG);
    await expect(page.locator('input[type="file"]')).toHaveCount(0);
    await context.close();
  }
});

test("signing out forgets the list", async ({ page, context }) => {
  await fakeStore(context);
  await page.goto("/en/catalogue/import");
  await chooseFile(page, "items.csv", list(2));
  await toCheck(page);
  const kept = (): Promise<string> =>
    page.evaluate(() => JSON.stringify(Object.entries(window.sessionStorage)));
  expect(await kept()).toContain("Item 1");
  await context.route("**/auth/sign-out", (route) => route.fulfill({ json: {} }));
  const out = page.getByRole("button", { name: "Sign out" });
  if (!(await out.isVisible())) await page.getByRole("button", { name: "More" }).last().click();
  await out.click();
  await expect(page).toHaveURL(/\/en(\/sign-in.*)?$/, LONG);
  expect(await kept()).not.toContain("Item 1");
});
