import { type Locator, type Page, expect, test } from "@playwright/test";

import { CATALOGUE_TEXT } from "../src/lib/catalogue-i18n";
import { type Lang, fill } from "../src/lib/i18n";
import { IMPORT_TEXT, countText, partText, problemText } from "../src/lib/import-i18n";
import { PUBLISH_ITEMS } from "../src/lib/import-draft";
import { money } from "../src/lib/orders";
import { AT, LOST, type Service, idOf, no } from "../test/fake-catalogue";
import { xlsx, zip } from "../test/xlsx";
import { chooseFile, fakeStore } from "./fake-store";
import { expectAccessible, expectNoBlue, expectNoCspViolations, pick, watchCsp } from "./helpers";

/**
 * "Add many at once" with the store's service played by this suite (its own code, over a store in
 * memory), so its answers can be lost, refused and late: a till's file from its columns to the list,
 * in both languages, with axe, CSP, no blue and the screen's width at every step; what a store reads
 * when a file is not one; leaving a list and coming back to it, from any tab or device, without
 * doubles; and the words it holds back. Against the real Worker, gateway and Postgres:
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
    await expect(row(needs, t.noName)).toContainText(t.p_name);
    await expect(row(needs, "Palm oil")).toHaveCount(2);
    await expect(row(needs, beer)).toContainText(
      problemText(lang, { kind: "alike", size: "355 ml" }, { name: beer, said: "", cents: 299 }),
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
    const nameless = row(needs, t.noName).getByRole("textbox");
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

    // It is finished: no list is left behind, here or on another device.
    await press(page, t.another);
    await expect(heading(page, t.fileTitle)).toBeFocused(LONG);
    await expect(heading(page, t.openTitle)).toHaveCount(0);
    // The same file again has nothing to add, and the till's columns are known by now.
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
    // The lists it was before are not kept beside the one it is.
    await expect.poll(() => fake.of("discardImport").length).toBe(2);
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

/** All this browser keeps of the page. */
const keptIn = (page: Page): Promise<string> =>
  page.evaluate(() =>
    JSON.stringify([Object.entries(sessionStorage), Object.entries(localStorage)]),
  );
/** Names are on the store's list once each. */
const expectOnce = (fake: Service, total: number): void => {
  expect(fake.rows).toHaveLength(total);
  expect(new Set(fake.rows.map(({ name }) => name)).size).toBe(total);
};
const openList = async (page: Page, file: string): Promise<void> => {
  await page.goto("/en/catalogue/import");
  await chooseFile(page, "items.csv", file);
  await expect(heading(page, en.matchTitle)).toBeVisible(LONG);
  await toCheck(page);
};

test("the connection goes half-way: what is saved is shown, and carrying on doubles nothing", async ({
  page,
  context,
}) => {
  const csp = await watchCsp(page);
  const total = PUBLISH_ITEMS * 2 + 10;
  const fake = await fakeStore(context);
  await openList(page, list(total));
  // The second call lands, and its answer and everything after it is lost.
  fake.odd = (method, n) =>
    method === "publishImport" && n >= 2 ? (n === 2 ? "lost" : LOST) : undefined;
  await press(page, countText("en", "publish", total));
  await expect(page.getByText(partText("en", "savingCount", PUBLISH_ITEMS, total))).toBeVisible(
    LONG,
  );
  await shot(page, "4-saving-en");
  await expect(page.getByText(en.savingBody, { exact: true })).toBeVisible();
  await expectAccessible(page);
  const paused = heading(page, partText("en", "pausedTitle", PUBLISH_ITEMS, total));
  await expect(paused).toBeFocused(LONG);
  await expect(paused).toBeInViewport();
  await expect(page.getByText(en.pausedUnsure)).toBeVisible();
  await expect(
    page.getByRole("button", { name: `${en.unsureTitle} (${String(total - PUBLISH_ITEMS)})` }),
  ).toBeVisible();
  const saved = page.getByRole("button", { name: `${en.savedTitle} (${String(PUBLISH_ITEMS)})` });
  await expect(saved).toBeVisible();
  expect((await saved.boundingBox())?.height).toBeGreaterThanOrEqual(44);
  await expectAccessible(page);
  await expectNoBlue(page);
  await expectNoCspViolations(page, csp);
  await expectNoSidewaysScroll(page);
  await shot(page, "4-paused-en");

  // Carrying on knows what landed; and after a reload the list says so by itself.
  fake.odd = (method) => (method === "publishImport" ? LOST : undefined);
  await press(page, en.carryOn);
  await expect(heading(page, partText("en", "pausedTitle", PUBLISH_ITEMS * 2, total))).toBeVisible(
    LONG,
  );
  await page.reload();
  await expect(page.getByRole("button", { name: "Publish 10 items" })).toBeVisible(LONG);
  fake.odd = () => undefined;
  await press(page, "Publish 10 items");
  await expect(heading(page, "10 items are saved")).toBeVisible(LONG);
  expectOnce(fake, total);
  // Opened again, it is what it came to; and nothing of it was ever kept in this browser.
  await page.reload();
  await expect(heading(page, countText("en", "done", total))).toBeVisible(LONG);
  expect(await keptIn(page)).not.toContain("Item 1");
});

test("a page closed while it publishes: opened again, only the rest is left", async ({
  page,
  context,
}) => {
  const total = PUBLISH_ITEMS + 10;
  const fake = await fakeStore(context);
  await openList(page, list(total));
  const at = page.url();
  // The first call is held at the service's door; the page goes before it is answered.
  let letGo = (): void => undefined;
  const isFree = new Promise<void>((resolve) => {
    letGo = resolve;
  });
  await page.route("**/publishImport", async (route) => {
    await isFree;
    await route.fallback().catch(() => undefined);
  });
  await press(page, countText("en", "publish", total));
  await expect(heading(page, en.savingTitle)).toBeVisible(LONG);
  await fake.answer("publishImport", {
    importId: at.slice(at.indexOf("#") + 1),
    itemIds: await idsOf(fake, at, PUBLISH_ITEMS),
    idempotencyKey: "the-call-that-landed",
  });
  await page.close({ runBeforeUnload: false });
  letGo();

  const again = await context.newPage();
  await again.goto(at);
  await press(again, "Publish 10 items");
  await expect(heading(again, "10 items are saved")).toBeVisible(LONG);
  expectOnce(fake, total);
});

async function idsOf(fake: Service, at: string, limit: number): Promise<string[]> {
  const importId = at.slice(at.indexOf("#") + 1);
  const answer = (await fake.answer("getImport", { importId, page: { limit } })) as {
    items: { itemId: string }[];
  };
  return answer.items.map(({ itemId }) => itemId);
}

test("two tabs with one list, both published at once: each item is there once", async ({
  page,
  context,
}) => {
  const total = PUBLISH_ITEMS * 2 + 10;
  const fake = await fakeStore(context);
  await openList(page, list(total));
  const copy = await context.newPage();
  await copy.goto(page.url());
  const publish = countText("en", "publish", total);
  await expect(copy.getByRole("button", { name: publish })).toBeVisible(LONG);
  fake.odd = (method, n) => (method === "publishImport" && n % 3 === 2 ? "lost" : undefined);
  await Promise.all([press(page, publish), press(copy, publish)]);
  for (const tab of [page, copy])
    await expect(
      heading(tab, countText("en", "done", total)).or(tab.getByText(en.changed)),
    ).toBeVisible(LONG);
  expectOnce(fake, total);
});

test("the same file on two devices is one list, and is there once", async ({
  page,
  context,
  browser,
}) => {
  const total = PUBLISH_ITEMS + 5;
  const fake = await fakeStore(context);
  const elsewhere = await browser.newContext();
  await fakeStore(elsewhere, { shared: fake });
  const other = await elsewhere.newPage();
  await Promise.all([openList(page, list(total)), openList(other, list(total))]);
  expect(new URL(other.url()).hash).toBe(new URL(page.url()).hash);
  expect(fake.of("addImportRows").length).toBeGreaterThanOrEqual(2);
  const publish = countText("en", "publish", total);
  await Promise.all([press(page, publish), press(other, publish)]);
  for (const device of [page, other])
    await expect(
      heading(device, countText("en", "done", total)).or(device.getByText(en.changed)),
    ).toBeVisible(LONG);
  expectOnce(fake, total);
  await elsewhere.close();
});

test("two different lists with the same items, published at once, add each item once", async ({
  page,
  context,
}) => {
  const fake = await fakeStore(context);
  const other = await context.newPage();
  await openList(page, list(30));
  await openList(other, list(31));
  expect(new URL(other.url()).hash).not.toBe(new URL(page.url()).hash);
  await Promise.all([press(page, "Publish 30 items"), press(other, "Publish 31 items")]);
  // One of them finds what the other added: it says so, or has nothing left to add.
  const isOver = /items? (?:is|are) saved$|^Nothing new was saved$/;
  for (const tab of [page, other])
    await expect(
      tab.getByRole("heading", { name: isOver }).or(tab.getByText(en.changed)),
    ).toBeVisible(LONG);
  for (const tab of [page, other]) {
    const left = tab.getByRole("button", { name: /^Publish / });
    if (await left.isVisible()) {
      await left.click();
      await expect(tab.getByRole("heading", { name: isOver })).toBeVisible(LONG);
    }
  }
  expectOnce(fake, 31);
});

test("a finger that taps twice publishes once", async ({ page, context }) => {
  const fake = await fakeStore(context);
  await openList(page, list(3));
  await page.getByRole("button", { name: "Publish 3 items" }).evaluate((button: HTMLElement) => {
    button.click();
    button.click();
  });
  await expect(heading(page, "3 items are saved")).toBeVisible(LONG);
  expect(fake.of("publishImport")).toHaveLength(1);
  expectOnce(fake, 3);
});

test("a file cut off on its way is sent again from where it was, and no row comes in twice", async ({
  page,
  context,
}) => {
  const fake = await fakeStore(context);
  await page.goto("/en/catalogue/import");
  await chooseFile(page, "items.csv", list(250));
  await expect(heading(page, en.matchTitle)).toBeVisible(LONG);
  fake.odd = (method, n) =>
    method === "addImportRows" && n >= 2 ? (n === 2 ? "lost" : LOST) : undefined;
  await page.getByRole("radio", { name: CATALOGUE_TEXT.en.tax_grocery }).check();
  await press(page, en.toCheck);
  await expect(page.getByText(partText("en", "sending", 100, 250))).toBeVisible(LONG);
  await shot(page, "2-columns-sending-en");
  await expect(page.getByRole("alert").getByText(en.sendFailed)).toBeVisible(LONG);
  await expectAccessible(page);
  await shot(page, "2-columns-cut-en");
  fake.odd = () => undefined;
  await press(page, en.toCheck);
  await expect(page.getByRole("button", { name: "Publish 250 items" })).toBeVisible(LONG);
  expect(fake.of("startImport").length).toBeGreaterThan(1);
  await page.reload();
  await expect(page.getByRole("button", { name: "Publish 250 items" })).toBeVisible(LONG);
});

for (const lang of ["en", "fr"] as const satisfies readonly Lang[]) {
  const t = IMPORT_TEXT[lang];

  test(`a list is there to carry on with on another device, or to throw away (${lang})`, async ({
    page,
    context,
    browser,
  }) => {
    const csp = await watchCsp(page);
    const locations = [
      { locationId: idOf(901), address: { line1: "12 Main St", city: "Toronto" } },
      { locationId: idOf(902), address: { line1: "9 King St", city: "Ottawa" } },
    ];
    const fake = await fakeStore(context, { locations });
    const elsewhere = await browser.newContext();
    await fakeStore(elsewhere, { shared: fake, locations });
    const first = await elsewhere.newPage();
    for (const file of ["Name,Price\nRice,5\nYam,market price\nOil,7\n", list(2)]) {
      await first.goto(`/${lang}/catalogue/import`);
      await chooseFile(first, "items.csv", file);
      await expect(heading(first, t.matchTitle)).toBeVisible(LONG);
      await toCheck(first, lang);
    }

    await page.goto(`/${lang}/catalogue/import`);
    const open = page.getByRole("region", { name: t.openTitle });
    await expect(open.getByRole("listitem")).toHaveCount(2, LONG);
    // The newest first, as the one next step.
    const [newest, older] = [open.getByRole("listitem").first(), open.getByRole("listitem").last()];
    await expect(newest).toContainText(fill(t.openReady, { n: "2" }));
    await expect(older).toContainText(fill(t.openNeeds, { n: "1" }));
    await expect(older).toContainText("12 Main St");
    await expectAccessible(page);
    await expectNoBlue(page);
    await expectNoCspViolations(page, csp);
    await expectNoSidewaysScroll(page);
    await shot(page, `1-open-${lang}`);

    // Thrown away only once it was asked and answered.
    await newest.getByRole("button", { name: /Throw away|Jeter/ }).click();
    const ask = page.getByRole("alertdialog");
    await expect(ask).toContainText(t.throwBody);
    await expectAccessible(page);
    await shot(page, `1-throw-${lang}`);
    await press(ask, t.throwNo);
    await expect(open.getByRole("listitem")).toHaveCount(2);
    await newest.getByRole("button", { name: /Throw away|Jeter/ }).click();
    await press(ask, t.throwYes);
    await expect(page.getByText(t.thrown)).toBeVisible(LONG);
    await expect(open.getByRole("listitem")).toHaveCount(1);

    // The other device still shows it: its next answer says that it is gone, and saves nothing.
    await press(first, countText(lang, "publish", 2));
    await expect(first.getByText(t.gone)).toBeVisible(LONG);
    expect(fake.rows).toHaveLength(0);

    // The one that is left, as it was left; settled here, it is settled there.
    await open.getByRole("button", { name: /Carry on|Continuer/ }).click();
    const needs = page.getByRole("region", { name: t.needsTitle });
    await expect(row(needs, "Yam")).toContainText("market price", LONG);
    await row(needs, "Yam").getByRole("textbox").fill("6");
    await press(row(needs, "Yam"), t.done);
    await expect(row(needs, "Yam")).toContainText(t.readyBadge);
    await expectAccessible(page);
    await shot(page, `3-check-back-${lang}`);
    await first.reload();
    await expect(first.getByText(fill(t.openReady, { n: "3" }), { exact: false })).toBeVisible(
      LONG,
    );
    await press(page, countText(lang, "publish", 3));
    await expect(heading(page, countText(lang, "done", 3))).toBeVisible(LONG);
    expect(fake.rows.map(({ name, priceCents }) => [name, priceCents])).toEqual([
      ...[
        ["Rice", 500],
        ["Yam", 600],
        ["Oil", 700],
      ],
    ]);
    await elsewhere.close();
  });

  test(`a word for age-restricted goods is settled by itself, word by word (${lang})`, async ({
    page,
    context,
  }) => {
    const csp = await watchCsp(page);
    const fake = await fakeStore(context, {
      words: { words: ["beer", "gin"], safe: ["root beer"] },
    });
    await page.goto(`/${lang}/catalogue/import`);
    const file = [
      ...["Name,Description,Price", "Beer bread,With gin and seeds,6.50", "Root beer,,2.50"],
      ...["Gin,,30.25", "Yam,,market price", "Television,,500", "Freezer,,900"],
    ];
    await chooseFile(page, "items.csv", file.join("\n"));
    await toCheck(page, lang);

    const words = page.getByRole("region", { name: t.wordsTitle });
    const needs = page.getByRole("region", { name: t.needsTitle });
    await expect(words.getByRole("listitem")).toHaveCount(2);
    await expect(row(words, "Beer bread")).toContainText(fill(t.p_word, { word: "beer" }));
    await expect(row(words, "Beer bread")).toContainText(fill(t.p_word, { word: "gin" }));
    // The only answer to many at once is about prices, in the other group, and never about a word.
    await expect(
      needs.getByRole("button", { name: fill(t.pricesRight, { n: "2" }) }),
    ).toBeVisible();
    await expect(needs.getByText(/beer|gin\b/i)).toHaveCount(0);
    await expect(words.getByText(t.wordsKept)).toBeVisible();
    await expectAccessible(page);
    await expectNoBlue(page);
    await expectNoCspViolations(page, csp);
    await expectNoSidewaysScroll(page);
    await shot(page, `3-words-${lang}`);
    await press(needs, fill(t.pricesRight, { n: "2" }));
    await expect(row(needs, "Television")).toContainText(t.readyBadge, LONG);
    await expect(row(needs, "Freezer")).toContainText(t.readyBadge, LONG);
    expect(fake.mistaken).toHaveLength(0);

    // One word at a time; the second is still there after the first.
    const bread = row(words, "Beer bread");
    const mistake = (word: string): Locator =>
      bread.getByRole("button", { name: fill(t.mistakeName, { word, name: "Beer bread" }) });
    await mistake("beer").click();
    await expect(mistake("beer")).toHaveCount(0, LONG);
    await expect(mistake("gin")).toBeVisible();
    expect(fake.mistaken.map(({ word }) => word)).toEqual(["beer"]);
    // Or another word for it: nothing is kept about anybody.
    await bread.getByRole("textbox", { name: CATALOGUE_TEXT[lang].description }).fill("With seeds");
    await press(bread, t.done);
    await expect(mistake("gin")).toHaveCount(0, LONG);
    expect(fake.mistaken).toHaveLength(1);
    // The answer was for the text as it was: in another, the word is asked about again.
    await mistake("beer").click();
    await expect(bread).toContainText(t.readyBadge, LONG);
    expect(fake.mistaken.map(({ word }) => word)).toEqual(["beer", "beer"]);
    // Neither: it is left out.
    await press(row(words, fill(t.p_word, { word: "gin" })), fill(t.leaveOutName, { name: "Gin" }));
    await expect(words.getByText(t.needsDone)).toBeVisible();
    await press(page, countText(lang, "publish", 4));
    await expect(heading(page, countText(lang, "done", 4))).toBeVisible(LONG);
    expect(fake.rows.map(({ name }) => name).sort()).toEqual([
      ...["Beer bread", "Freezer", "Root beer", "Television"],
    ]);
  });
}

test("an answer that is lost, or was given elsewhere, is said once and shown as it is", async ({
  page,
  context,
}) => {
  const fake = await fakeStore(context);
  await openList(page, "Name,Price\nMillet,\nYam,\nOil,5\n");
  const needs = page.getByRole("region", { name: en.needsTitle });
  // Nothing gets through: what was typed stays, and says so.
  fake.odd = (method) => (method === "saveImportItem" ? LOST : undefined);
  await row(needs, "Millet").getByRole("textbox").fill("4.25");
  await press(row(needs, "Millet"), en.done);
  await expect(row(needs, "Millet").getByText(en.itemFailed)).toBeVisible(LONG);
  await expect(row(needs, "Millet").getByRole("textbox")).toHaveValue("4.25");
  await expect(page.getByRole("button", { name: "Publish 1 item" })).toBeEnabled();
  await expectAccessible(page);
  await shot(page, "3-check-failed-en");
  // The next one lands unheard: the same call again answers it.
  const before = fake.of("saveImportItem").length;
  fake.odd = (method, n) => (method === "saveImportItem" && n === before + 1 ? "lost" : undefined);
  await press(row(needs, "Millet"), en.done);
  await expect(row(needs, "Millet")).toContainText(en.readyBadge, LONG);
  const keys = fake
    .of("saveImportItem")
    .slice(before)
    .map(({ body }) => body["idempotencyKey"]);
  expect(keys).toHaveLength(2);
  expect(new Set(keys).size).toBe(1);

  // Left out and published on another device meanwhile: this one is told, and shows it.
  const other = await context.newPage();
  await other.goto(page.url());
  await press(other, fill(en.leaveOutName, { name: "Yam" }));
  const theirs = other.getByRole("region", { name: en.needsTitle });
  await expect(row(theirs, "Yam").getByRole("button", { name: en.putBack })).toBeVisible(LONG);
  await press(page, "Publish 2 items");
  await expect(heading(page, "2 items are saved")).toBeVisible(LONG);
  await press(other, "Publish 2 items");
  await expect(heading(other, "2 items are saved").or(other.getByText(en.changed))).toBeVisible(
    LONG,
  );
  expect(fake.rows.map(({ name, priceCents }) => [name, priceCents])).toEqual([
    ...[
      ["Millet", 425],
      ["Oil", 500],
    ],
  ]);
});

test("the next item is under the fingers, however slowly the page is drawn", async ({
  page,
  context,
}) => {
  await fakeStore(context);
  // On a slow phone a frame can come before the answer is drawn: here it always does.
  await page.addInitScript(() => {
    window.requestAnimationFrame = (run) => {
      queueMicrotask(() => {
        run(performance.now());
      });
      return 0;
    };
  });
  await openList(page, "Name,Price\nMillet,\nYam,\nOil,5\n");
  const needs = page.getByRole("region", { name: en.needsTitle });
  await row(needs, "Millet").getByRole("textbox").focus();
  await page.keyboard.type("4.25");
  await page.keyboard.press("Enter");
  await expect(row(needs, "Millet")).toContainText(en.readyBadge, LONG);
  await expect(row(needs, "Yam").getByRole("textbox")).toBeFocused();
  await page.keyboard.type("6");
  await page.keyboard.press("Enter");
  await expect(heading(page, en.needsTitle)).toBeFocused(LONG);
  // One typed over where it stands: into its form, and back to its button.
  const ready = page.getByRole("region", { name: en.readyTitle });
  const edit = row(ready, "Oil").getByRole("button", { name: fill(en.editName, { name: "Oil" }) });
  await edit.click();
  const name = ready.getByRole("textbox", { name: en.field_name }).first();
  await expect(name).toBeFocused();
  await name.fill("Palm oil");
  await page.keyboard.press("Enter");
  await expect(
    ready.getByRole("button", { name: fill(en.editName, { name: "Palm oil" }) }),
  ).toBeFocused(LONG);
});

test("a price changed on another device is shown again before anything is saved", async ({
  page,
  context,
}) => {
  const fake = await fakeStore(context, { rows: [{ name: "Item 1", priceCents: 450 }] });
  await openList(page, list(2));
  const ready = page.getByRole("region", { name: en.readyTitle });
  await expect(row(ready, "Item 1")).toContainText("$4.50");
  fake.touch("Item 1", { priceCents: 475 });
  await press(page, "Publish 2 items");
  await expect(page.getByRole("alert").getByText(en.changed)).toBeVisible(LONG);
  await expect(row(ready, "Item 1")).toContainText("$4.75");
  await expectAccessible(page);
  await shot(page, "3-check-changed-en");
  expect(fake.of("publishImport")).toHaveLength(0);
  await press(page, "Publish 2 items");
  await expect(heading(page, "2 items are saved")).toBeVisible(LONG);
  expect(fake.row("Item 1")).toMatchObject({ priceCents: 500 });
});

test("a long file is shown as one list, and goes as one", async ({ page, context }) => {
  const fake = await fakeStore(context);
  await openList(page, list(620));
  await expect(page.getByRole("button", { name: "Publish 620 items" })).toBeVisible(LONG);
  expect(fake.of("startImport")).toHaveLength(2);
  await page.reload();
  await expect(page.getByRole("button", { name: "Publish 620 items" })).toBeVisible(LONG);
  await press(page, en.throwThis);
  await press(page.getByRole("alertdialog"), en.throwYes);
  await expect(page.getByText(en.thrown)).toBeVisible(LONG);
  await expect(heading(page, en.openTitle)).toHaveCount(0);
  expect(new URL(page.url()).hash).toBe("");
});

test("ten unfinished lists are enough: the next file waits, and says why", async ({
  page,
  context,
}) => {
  const fake = await fakeStore(context);
  for (let i = 0; i < 10; i += 1)
    await fake.answer("startImport", {
      ...{ locationId: AT, source: "csv", fileHash: String(i).repeat(64) },
      defaults: { kind: "product", category: "groceries", taxCategory: "grocery" },
      idempotencyKey: `another-list-${String(i)}`,
    });
  await page.goto("/en/catalogue/import");
  await chooseFile(page, "items.csv", list(2));
  await expect(heading(page, en.matchTitle)).toBeVisible(LONG);
  await page.getByRole("radio", { name: CATALOGUE_TEXT.en.tax_grocery }).check();
  await press(page, en.toCheck);
  await expect(page.getByText(en.file_tooManyOpen).first()).toBeVisible(LONG);
  const open = page.getByRole("region", { name: en.openTitle });
  // Nothing came of these: there is only throwing them away, all in one go.
  await expect(open.getByRole("listitem")).toHaveCount(1);
  await expect(open.getByText(fill(en.openEmpties, { n: "10" }))).toBeVisible();
  await expect(open.getByRole("button", { name: /Carry on/ })).toHaveCount(0);
  await expectAccessible(page);
  await shot(page, "1-open-many-en");
  await press(open, fill(en.throwEmpties, { n: "10" }));
  const ask = page.getByRole("alertdialog");
  await expect(ask).toContainText(fill(en.throwEmptiesTitle, { n: "10" }));
  await expectAccessible(page);
  await shot(page, "1-throw-many-en");
  await press(ask, en.throwEmptiesYes);
  await expect(page.getByText(en.thrown)).toBeVisible(LONG);
  await expect(open).toHaveCount(0);
  await chooseFile(page, "items.csv", list(2));
  await expect(heading(page, en.matchTitle)).toBeVisible(LONG);
  await toCheck(page);
  await expect(page.getByRole("button", { name: "Publish 2 items" })).toBeEnabled();
});

test("other columns make another list, and the one before goes only while nobody has touched it", async ({
  page,
  context,
}) => {
  const fake = await fakeStore(context);
  const again = async (tax: string): Promise<void> => {
    await press(page, en.toColumns);
    await page.getByRole("radio", { name: tax }).check();
    await press(page, en.toCheck);
    await expect(heading(page, en.checkTitle)).toBeVisible(LONG);
  };
  await openList(page, "Name,Price\nMillet,\nYam,6\n");
  // Nobody has said anything of it: it goes.
  await again(CATALOGUE_TEXT.en.tax_general);
  await expect.poll(() => fake.of("discardImport").length).toBe(1);

  // A price typed on this one: it is somebody's work, so it stays to carry on with.
  const needs = page.getByRole("region", { name: en.needsTitle });
  await row(needs, "Millet").getByRole("textbox").fill("4.25");
  await press(row(needs, "Millet"), en.done);
  await expect(row(needs, "Millet")).toContainText(en.readyBadge, LONG);
  const read = fake.of("getImport").length;
  await again(CATALOGUE_TEXT.en.tax_grocery);
  await expect.poll(() => fake.of("getImport").length).toBeGreaterThan(read + 1);
  await page.goto("/en/catalogue/import");
  const open = page.getByRole("region", { name: en.openTitle });
  await expect(open.getByRole("listitem")).toHaveCount(2, LONG);
  await expect(open.getByText(fill(en.openReady, { n: "2" }))).toHaveCount(1);
  expect(fake.of("discardImport")).toHaveLength(1);
});

test("an answer still on its way when the check is left holds nothing up afterwards", async ({
  page,
  context,
}) => {
  const fake = await fakeStore(context);
  await openList(page, "Name,Price\nMillet,\nYam,6\n");
  let arrive = (): void => undefined;
  const slow = new Promise<void>((resolve) => {
    arrive = resolve;
  });
  await page.route("**/saveImportItem", async (route) => {
    await slow;
    await route.fallback();
  });
  const needs = page.getByRole("region", { name: en.needsTitle });
  await row(needs, "Millet").getByRole("textbox").fill("4.25");
  await press(row(needs, "Millet"), en.done);
  await press(page, en.toColumns);
  await press(page, en.toCheck);
  await expect(heading(page, en.checkTitle)).toBeVisible(LONG);
  await expect(page.getByRole("button", { name: "Publish 1 item" })).toBeEnabled(LONG);
  arrive();
  await expect.poll(() => fake.of("saveImportItem").length).toBe(1);
  // What came of it is shown before anything is published.
  await press(page, "Publish 1 item");
  await expect(heading(page, "1 item is saved").or(page.getByText(en.changed))).toBeVisible(LONG);
  expect(fake.rows.length).toBeLessThanOrEqual(1);
});

test("a session that ends leaves the list with the store, and nothing in the browser", async ({
  page,
  context,
}) => {
  const fake = await fakeStore(context);
  await openList(page, list(2));
  fake.odd = (method) => (method === "publishImport" ? no(401, "UNAUTHENTICATED") : undefined);
  await press(page, "Publish 2 items");
  await expect(page).not.toHaveURL(/import/, LONG);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible(LONG);
  expect(page.url()).not.toContain("#");
  expect(await keptIn(page)).not.toContain("Item 1");
  fake.odd = () => undefined;
  await page.goto("/en/catalogue/import");
  await page.getByRole("button", { name: /^Carry on/ }).click();
  await press(page, "Publish 2 items");
  await expect(heading(page, "2 items are saved")).toBeVisible(LONG);
  expectOnce(fake, 2);
});

for (const lang of ["en", "fr"] as const satisfies readonly Lang[]) {
  const t = IMPORT_TEXT[lang];

  test(`another brand and a hidden item are the store's to say (${lang})`, async ({
    page,
    context,
  }) => {
    const fake = await fakeStore(context, {
      rows: [
        { name: "Basmati rice", sizeLabel: "10 lb", priceCents: 1499 },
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
    // That price is ready, so the page does not say that nothing is.
    await expect(page.getByRole("button", { name: countText(lang, "publish", 1) })).toBeVisible();
    await expect(page.getByText(t.readyNone)).toHaveCount(0);
    await expectAccessible(page);
    await expectNoSidewaysScroll(page);
    await shot(page, `3-check-asks-${lang}`);
    await press(row(needs, "Basmati rice").first(), t.itsSame);
    await expect(row(needs, "Basmati rice").first()).toContainText(t.readyBadge);
    await expect(row(needs, "Basmati rice").last()).toContainText(t.readyBadge);
    await press(hidden, fill(t.showAgainName, { name: "Dried hibiscus" }));
    const ready = page.getByRole("region", { name: t.readyTitle });
    await expect(row(ready, "Dried hibiscus")).toContainText(t.shownBadge);
    await expect(hidden.getByRole("listitem")).toHaveCount(2);
    await expect(hidden.getByRole("button").first()).toBeFocused();

    // Another brand of the list's one is asked about before anything is saved.
    await expect(row(needs, "Palm oil")).toContainText("Zomi");
    await expect(row(needs, "Palm oil")).toContainText("Praise");

    // The two of Basmati, the malt drink's price, and the hibiscus.
    await press(page, countText(lang, "publish", 4));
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
    await expectAccessible(page);
    await press(row(needs, "Palm oil"), t.itsNew);
    await press(page, countText(lang, "publish", 1));
    await expect(heading(page, countText(lang, "done", 1))).toBeVisible(LONG);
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

test("high prices the store said are dollars are not asked about one by one", async ({
  page,
  context,
}) => {
  const fake = await fakeStore(context);
  await page.goto("/en/catalogue/import");
  await chooseFile(page, "items.csv", "Name,Price\nFreezer,1299\nTelevision,499\nFan,349\n");
  await expect(heading(page, en.matchTitle)).toBeVisible(LONG);
  await page.getByRole("radio", { name: CATALOGUE_TEXT.en.tax_general }).check();
  await press(page, en.toCheck);
  await page.getByRole("radio", { name: en.dollars }).check();
  await press(page, en.toCheck);
  await expect(page.getByRole("button", { name: "Publish 3 items" })).toBeEnabled(LONG);
  await press(page, "Publish 3 items");
  await expect(heading(page, "3 items are saved")).toBeVisible(LONG);
  expect(fake.rows.map(({ priceCents }) => priceCents)).toEqual([129_900, 49_900, 34_900]);
});

test("a price far from the store's own is asked about, though the file is in dollars", async ({
  page,
  context,
}) => {
  const fake = await fakeStore(context, {
    rows: [
      { name: "Drill", priceCents: 24_990 },
      { name: "Kettle", priceCents: 1_299 },
    ],
  });
  await page.goto("/en/catalogue/import");
  await chooseFile(
    page,
    "items.csv",
    "Name,Price\nFreezer,1299\nTelevision,499\nDrill,2\nKettle,1299\n",
  );
  await expect(heading(page, en.matchTitle)).toBeVisible(LONG);
  await page.getByRole("radio", { name: CATALOGUE_TEXT.en.tax_general }).check();
  await press(page, en.toCheck);
  await page.getByRole("radio", { name: en.dollars }).check();
  await press(page, en.toCheck);
  const needs = page.getByRole("region", { name: en.needsTitle });
  await expect(row(needs, "Drill")).toContainText(
    fill(en.p_unusualWas, { was: "$249.90", price: "$2.00" }),
    LONG,
  );
  await expect(row(needs, "Kettle")).toContainText(
    fill(en.p_unusualWas, { was: "$12.99", price: "$1,299.00" }),
  );
  await expect(page.getByRole("button", { name: "Publish 2 items" })).toBeEnabled(LONG);
  await expect(row(needs, "Freezer")).toHaveCount(0);
  expect(fake.of("saveImportItem")).toHaveLength(2);
});

test("one the service will not take is named, and the others are saved without it", async ({
  page,
  context,
}) => {
  const fake = await fakeStore(context, { rows: [{ name: "Oil", priceCents: 900 }] });
  await openList(page, "Name,Price\nRice,5\nOil,6\nYam,7\n");
  // Put on sale in the moment before it is saved.
  fake.odd = (method) => {
    if (method === "publishImport") fake.touch("Oil", { salePriceCents: 650 });
    return undefined;
  };
  await press(page, "Publish 3 items");
  await expect(heading(page, "2 items are saved")).toBeVisible(LONG);
  await expect(page.getByText("1 item still needs you")).toBeVisible();
  await shot(page, "5-done-left-en");
  fake.odd = () => undefined;
  await press(page, en.leftGo);
  const needs = page.getByRole("region", { name: en.needsTitle });
  await expect(row(needs, "Oil")).toContainText("$6.50", LONG);
  await row(needs, "Oil").getByRole("textbox").fill("8");
  await press(row(needs, "Oil"), en.done);
  await press(page, "Publish 1 item");
  await expect(heading(page, "1 item is saved")).toBeVisible(LONG);
  expect(fake.rows.map(({ name, priceCents }) => [name, priceCents])).toEqual([
    ...[
      ["Oil", 800],
      ["Rice", 500],
      ["Yam", 700],
    ],
  ]);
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
  fake.odd = (method) => (method === "publishImport" ? no(403, "FORBIDDEN") : undefined);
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
