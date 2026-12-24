import { readFileSync } from "node:fs";

import {
  type BrowserContext,
  type Locator,
  type Page,
  type Route,
  expect,
  test,
} from "@playwright/test";

import { expectAccessible, expectNoBlue, expectNoCspViolations, watchCsp } from "../e2e/helpers";
import { catalogueWords } from "../src/lib/catalogue-i18n";
import { monthPeriod, monthText, monthTitle, monthsOf } from "../src/lib/earnings";
import { EARNINGS_TEXT } from "../src/lib/earnings-i18n";
import { localAt } from "../src/lib/home";
import { type Lang, MESSAGES, SUPPORT_EMAIL, fill } from "../src/lib/i18n";
import {
  type SeedOptions,
  seedHours,
  seedOwed,
  seedPayout,
  seedRefund,
  seedSale,
  seedTeamMember,
  seedVendorPerson,
  setStoreSince,
} from "./db";
import { asOwnClient, signedIn } from "./stack";

/**
 * Earnings on the real stack: the month's figures, what is not paid out yet and the payouts, all
 * written in Postgres as the wallet leaves them and read back on the page through the real gateway
 * and wallet-payments-service. Only the owner sees any of it: a manager and staff are told so and
 * no figure is sent to their browser. Axe, CSP, no blue and the screen's width at 390 and 1440 px.
 * With E2E_SHOTS_DIR it photographs each screen.
 */
test.skip(process.env["E2E_REAL_SKIP"] !== undefined, process.env["E2E_REAL_SKIP"] ?? "");

test.beforeEach(async ({ context }, info) => {
  await asOwnClient(context, info.testId);
});

const en = EARNINGS_TEXT.en;
const LONG = { timeout: 30_000 };
const dir = process.env["E2E_SHOTS_DIR"];
const isPhone = () => test.info().project.name.includes("mobile");
const API = "/api/wallet-payments-service";

/** The seeded stores' time zone, and their last three months, newest first. */
const ZONE = "America/Winnipeg";
/** Its offsets are the same in every release of the time zone data (test/home.test.ts). */
const TORONTO = "America/Toronto";
const NBSP = "\u00a0";
const months = (zone = ZONE): [string, string, string] => {
  const now = Date.now();
  const back = monthsOf(new Date(now - 100 * 86_400_000).toISOString(), zone, now);
  const [first, second, third] = back;
  if (first === undefined || second === undefined || third === undefined) throw new Error("months");
  return [first, second, third];
};
/** Noon UTC on a day of the month: the same day there and in the store's zone. */
const on = (month: string, day = "01"): string => `${month}-${day}T12:00:00Z`;

async function shot(page: Page, name: string): Promise<void> {
  if (dir === undefined) return;
  await page.waitForFunction(
    () =>
      document.getAnimations().every((a) => a.playState !== "running") &&
      [...document.images]
        .filter((img) => img.checkVisibility())
        .every((img) => img.complete && img.naturalWidth > 0),
  );
  // A full-page picture ends the phone's touch emulation, so the open list is never one.
  const open = await page.getByRole("listbox").count();
  if (open === 0) {
    // As the page stands at rest: nothing focused, nothing under the mouse.
    await page.mouse.move(0, 0);
    await page.evaluate(() => {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    });
  }
  await page.screenshot({
    path: `${dir}/${name}-${test.info().project.name}.png`,
    fullPage: open === 0,
  });
}

async function checks(page: Page, csp: string[]): Promise<void> {
  await expectAccessible(page);
  await expectNoBlue(page);
  await expectNoCspViolations(page, csp);
  // A screen reader hears a change once, and no two parts of the page go by one name.
  await expect(
    page.locator('[aria-live] :is([role="status"], [role="alert"], [aria-live])'),
  ).toHaveCount(0);
  const named = await page
    .locator("main [aria-labelledby]:visible")
    .evaluateAll((all) => all.map((el) => el.getAttribute("aria-labelledby")));
  expect(named).toEqual([...new Set(named)]);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
  ).toBeLessThanOrEqual(0);
}

/** An owner signed in to a store that applied in the oldest of `months()`. */
async function openStore(
  context: BrowserContext,
  options: SeedOptions = {},
): Promise<{ vendorId: string; locationId: string }> {
  const owner = await seedVendorPerson({ storeName: "Corner Market", ...options });
  const locationId = owner.locationId ?? "";
  seedHours(locationId);
  setStoreSince(owner.vendorId, on(months()[2]));
  await signedIn(context, owner);
  return { vendorId: owner.vendorId, locationId };
}

const card = (page: Page, name: string): Locator => page.getByRole("region", { name });
/** A label's figure in the month's card. */
const figure = (within: Locator, label: string): Locator =>
  within.locator("dt", { hasText: label }).locator("xpath=following-sibling::dd[1]");
/** The month's card, once it shows this month. */
const statementOf = async (page: Page, lang: Lang, month: string): Promise<Locator> => {
  await expect(page.getByRole("combobox", { name: EARNINGS_TEXT[lang].month })).toContainText(
    monthTitle(month, lang),
    LONG,
  );
  return card(page, EARNINGS_TEXT[lang].statement);
};
/** The menu's Earnings item, wherever this size keeps the menu. */
async function menuItem(page: Page, lang: Lang): Promise<Locator> {
  if (isPhone()) await page.getByRole("button", { name: MESSAGES[lang].navMore }).click(LONG);
  const item = (name: string): Locator =>
    page.getByRole("link", { name, exact: true }).filter({ visible: true });
  // The menu is open once its foot shows.
  await expect(item(MESSAGES[lang].help)).toBeVisible(LONG);
  return item(EARNINGS_TEXT[lang].title);
}
const pickMonth = async (page: Page, lang: Lang, month: string): Promise<void> => {
  await page.getByRole("combobox", { name: EARNINGS_TEXT[lang].month }).click();
  await page.getByRole("option", { name: monthTitle(month, lang) }).click();
};

/** The calls this page made to the wallet, as [method, status]. */
function watchWallet(page: Page): [string, number][] {
  const calls: [string, number][] = [];
  page.on("response", (r) => {
    const { pathname } = new URL(r.url());
    if (pathname.startsWith(API)) calls.push([pathname.slice(API.length + 1), r.status()]);
  });
  return calls;
}

/** What this page asks the wallet from now on, as it is asked (answered or not). */
function watchAsked(page: Page): string[] {
  const asked: string[] = [];
  page.on("request", (r) => {
    const { pathname } = new URL(r.url());
    if (pathname.startsWith(API)) asked.push(pathname.slice(API.length + 1));
  });
  return asked;
}

const EXPECTED = {
  en: {
    earned: "$1,362.02",
    sales: "$1,284.60",
    fee: "-$64.23",
    refunds: "-$12.50",
    tax: "$154.15",
    held: "$1,374.02",
    dispute: "$20.00",
    earlier: { earned: "$380.00", sales: "$400.00", fee: "-$20.00" },
    payouts: ["$88.10", "$412.35", "$1,019.00"],
    stillHeld: "Still counted in “Not paid out yet”.",
  },
  fr: {
    earned: "1 362,02 $",
    sales: "1 284,60 $",
    fee: "-64,23 $",
    refunds: "-12,50 $",
    tax: "154,15 $",
    held: "1 374,02 $",
    dispute: "20,00 $",
    earlier: { earned: "380,00 $", sales: "400,00 $", fee: "-20,00 $" },
    payouts: ["88,10 $", "412,35 $", "1 019,00 $"],
    stillHeld: "Toujours compté dans « Pas encore versé ».",
  },
} as const;

/** The payouts themselves: the last row, a link, is the way to the bank page. */
const payoutRows = (card: Locator) =>
  card.getByRole("listitem").filter({ hasNot: card.page().getByRole("link") });

for (const lang of ["en", "fr"] as const satisfies readonly Lang[]) {
  const t = EARNINGS_TEXT[lang];
  const want = EXPECTED[lang];

  test(`the owner sees the month, what is owed and the payouts, and goes back a month (${lang})`, async ({
    page,
    context,
  }) => {
    const csp = await watchCsp(page);
    const { vendorId } = await openStore(
      context,
      lang === "fr" ? { storeName: "Épicerie Lavoie" } : {},
    );
    const [now, before] = months();
    seedSale(vendorId, 100_000, 5_000, { at: on(now), taxCents: 12_000, disputeCents: 2_000 });
    seedSale(vendorId, 28_460, 1_423, { at: on(now), taxCents: 3_415 });
    seedRefund(vendorId, 1_250, on(now));
    seedSale(vendorId, 40_000, 2_000, { at: on(before, "15") });
    // Another store's sale never shows here.
    const other = await seedVendorPerson({ storeName: "Other Store" });
    seedSale(other.vendorId, 999_900, 50_000, { at: on(now) });
    seedOwed(vendorId, 137_402 + 1_250);
    seedPayout(vendorId, { from: `${before}-01`, to: `${before}-07` }, 101_900, {
      sentAt: on(before, "16"),
    });
    seedPayout(vendorId, { from: `${before}-08`, to: `${before}-14` }, 41_235, {
      sentAt: on(before, "23"),
    });
    seedPayout(vendorId, { from: `${before}-15`, to: `${before}-21` }, 8_810, "failed");

    // From the menu: beside the page on a computer, in the drawer behind More on a phone.
    await page.goto(`/${lang}`);
    await (await menuItem(page, lang)).click(LONG);
    await expect(page).toHaveURL((url) => url.pathname === `/${lang}/earnings`);
    await expect(page.getByRole("heading", { level: 1, name: t.title })).toBeVisible(LONG);

    const month = await statementOf(page, lang, now);
    await expect(month).toContainText(want.earned, LONG);
    await expect(month).toContainText(t.earnedSoFar);
    await expect(figure(month, t.sales)).toHaveText(want.sales);
    await expect(figure(month, t.fee)).toHaveText(want.fee);
    await expect(figure(month, t.refunds)).toHaveText(want.refunds);
    await expect(figure(month, t.tax)).toHaveText(want.tax);
    await expect(month).toContainText(t.refundNote);

    const payouts = card(page, t.payouts);
    await expect(payouts).toContainText(want.held);
    await expect(payouts).toContainText(fill(t.dispute, { amount: want.dispute }));
    const rows = payoutRows(payouts);
    await expect(rows).toHaveCount(3);
    // Newest first; the one that failed says its money is in the balance above, and weighs less.
    await expect(rows.nth(0)).toContainText(want.payouts[0]);
    await expect(rows.nth(0)).toContainText(t.payout_failed);
    await expect(rows.nth(0)).toContainText(want.stillHeld);
    await expect(rows.nth(0).getByText(want.payouts[0])).toHaveCSS("font-weight", "400");
    await expect(rows.nth(1).getByText(want.payouts[1])).toHaveCSS("font-weight", "600");
    await expect(rows.nth(1)).toContainText(want.payouts[1]);
    await expect(rows.nth(2)).toContainText(want.payouts[2]);
    const sentDay = new Intl.DateTimeFormat(lang === "en" ? "en-CA" : "fr-CA", {
      timeZone: ZONE,
      month: "short",
      day: "numeric",
      year: "numeric",
    });
    await expect(rows.nth(1)).toContainText(sentDay.format(new Date(on(before, "23"))));
    await expect(rows.nth(2)).toContainText(sentDay.format(new Date(on(before, "16"))));
    await expect(payouts.getByRole("button", { name: t.more })).toHaveCount(0);
    // Under them, quietly, the way to the bank page (D-255).
    await expect(payouts.getByRole("link", { name: MESSAGES[lang].bankTitle })).toHaveAttribute(
      "href",
      `/${lang}/settings/payouts`,
    );

    // The store's months: a list under the button, a sheet from the bottom on a phone.
    await page.getByRole("combobox", { name: t.month }).click();
    await expect(page.getByRole("option")).toHaveCount(3);
    await expect(page.getByRole("dialog", { name: t.month })).toHaveCount(isPhone() ? 1 : 0);
    if (isPhone()) {
      const row = page.getByRole("option").first();
      expect((await row.boundingBox())?.height).toBeGreaterThanOrEqual(44);
      await expect(row.getByText(monthTitle(now, lang))).toHaveCSS("font-size", "16px");
    }
    await expectAccessible(page);
    await shot(page, `earnings-months-${lang}`);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("option")).toHaveCount(0);
    // One ring, on the box itself.
    const trigger = page.getByRole("combobox", { name: t.month });
    await expect(trigger).toBeFocused();
    await expect(trigger).toHaveCSS("outline-style", "none");
    if (dir !== undefined) {
      await page.screenshot({
        path: `${dir}/earnings-focus-${lang}-${test.info().project.name}.png`,
      });
    }
    await checks(page, csp);
    await shot(page, `earnings-${lang}`);

    // The month as a file: the figures on the page, in cents as the wallet writes them.
    const fileOf = async (within: Locator, of: string): Promise<string> => {
      const downloading = page.waitForEvent("download");
      await within.getByRole("button", { name: t.download }).click();
      const file = await downloading;
      const { from, to } = monthPeriod(of, ZONE, Date.now());
      expect(file.suggestedFilename()).toBe(`hey-dovo-statement-${from}-${to}.csv`);
      const [head = "", row = ""] = readFileSync(await file.path(), "utf8").split("\r\n");
      expect(head).toContain(
        '"from","to","sales_cents","commission_cents","refunds_cents","tax_collected_cents"',
      );
      expect(row).toContain(`"${from}","${to}",`);
      return row;
    };
    expect(await fileOf(month, now)).toContain('"128460","6423","1250","15415"');

    // Another month: its own figures, and no refund or tax line where there was none.
    await pickMonth(page, lang, before);
    const earlier = await statementOf(page, lang, before);
    await expect(earlier).toContainText(want.earlier.earned, LONG);
    await expect(earlier).toContainText(t.earned);
    await expect(figure(earlier, t.sales)).toHaveText(want.earlier.sales);
    await expect(figure(earlier, t.fee)).toHaveText(want.earlier.fee);
    await expect(earlier.getByText(t.refunds, { exact: true })).toHaveCount(0);
    await expect(earlier.getByText(t.tax, { exact: true })).toHaveCount(0);
    await expect(earlier).not.toContainText(t.refundNote);
    await checks(page, csp);

    expect(await fileOf(earlier, before)).toContain('"40000","2000","0","0"');

    // A month with nothing in it says so.
    await pickMonth(page, lang, months()[2]);
    const quiet = await statementOf(page, lang, months()[2]);
    await expect(
      quiet.getByText(fill(t.quietTitle, { month: monthText(months()[2], lang) })),
    ).toBeVisible(LONG);
    await checks(page, csp);
    await shot(page, `earnings-quiet-${lang}`);
  });
}

test("a month ends at midnight on the store's own clock, not at midnight UTC (D-220)", async ({
  page,
  context,
}) => {
  const { vendorId } = await openStore(context, { timezone: TORONTO });
  const [now, before] = months(TORONTO);
  // 04:00 UTC in summer, 05:00 in winter.
  const midnight = [4, 5]
    .map((hour) => Date.parse(`${now}-01T0${String(hour)}:00:00Z`))
    .find((at) => localAt(TORONTO, at).time === "00:00");
  if (midnight === undefined) throw new Error("no midnight");
  // The month's last evening there, hours into the next month in UTC.
  seedSale(vendorId, 10_000, 500, { at: new Date(midnight - 60_000).toISOString() });
  seedSale(vendorId, 7_000, 350, { at: new Date(midnight + 1_000).toISOString() });
  await page.goto("/en/earnings");
  await expect(figure(await statementOf(page, "en", now), en.sales)).toHaveText("$70.00", LONG);
  await pickMonth(page, "en", before);
  await expect(figure(await statementOf(page, "en", before), en.sales)).toHaveText("$100.00", LONG);
});

test("a refund counts in the month it was made, with its tax, even when nothing was sold (en, fr)", async ({
  page,
  context,
}) => {
  const csp = await watchCsp(page);
  const { vendorId } = await openStore(context);
  const [now, before] = months();
  // $40.00 and its $5.20 of tax, less our $2.00: $43.20 of credit, all taken back a month later.
  seedSale(vendorId, 4_000, 200, { at: on(before, "10"), taxCents: 520 });
  seedOwed(vendorId, 4_320);
  seedRefund(vendorId, 4_320, on(now));
  for (const [lang, sum] of [
    ["en", "$43.20"],
    ["fr", `43,20${NBSP}$`],
  ] as const) {
    const t = EARNINGS_TEXT[lang];
    await page.goto(`/${lang}/earnings`);
    const month = await statementOf(page, lang, now);
    await expect(month.locator(".vp-week__sum")).toHaveText(`-${sum}`, LONG);
    await expect(month).toContainText(t.refundedMore);
    await expect(figure(month, t.refunds)).toHaveText(`-${sum}`);
    await expect(month).toContainText(t.refundNote);
    await checks(page, csp);
    await shot(page, `earnings-refunded-${lang}`);
    await pickMonth(page, lang, before);
    const earlier = await statementOf(page, lang, before);
    await expect(earlier.locator(".vp-week__sum")).toHaveText(sum, LONG);
    await expect(earlier).toContainText(t.earned);
    await expect(earlier).not.toContainText(t.refundNote);
  }
});

test("older payouts are one press away, eight at a time", async ({ page, context }) => {
  const { vendorId } = await openStore(context);
  const [now] = months();
  seedSale(vendorId, 10_000, 500, { at: on(now) });
  for (let i = 1; i <= 11; i++) {
    const day = `2026-01-${String(i).padStart(2, "0")}`;
    seedPayout(vendorId, { from: day, to: day }, i * 100, { sentAt: `${day}T18:00:00Z` });
  }
  await page.goto("/en/earnings");
  const payouts = card(page, en.payouts);
  await expect(payoutRows(payouts)).toHaveCount(8, LONG);
  await expect(payoutRows(payouts).first()).toContainText("$11.00");
  await payouts.getByRole("button", { name: en.more }).click();
  await expect(payoutRows(payouts)).toHaveCount(11, LONG);
  await expect(payoutRows(payouts).last()).toContainText("$1.00");
  await expect(payouts.getByRole("button", { name: en.more })).toHaveCount(0);
});

for (const [role, lang] of [
  ["manager", "en"],
  ["staff", "fr"],
] as const) {
  test(`${role} is told the earnings are the owner's, and is sent no figure (${lang})`, async ({
    page,
    context,
    baseURL,
  }) => {
    const t = EARNINGS_TEXT[lang];
    const csp = await watchCsp(page);
    const owner = await seedVendorPerson({ storeName: "Corner Market" });
    const locationId = owner.locationId ?? "";
    seedHours(locationId);
    seedSale(owner.vendorId, 128_460, 6_423, { at: on(months()[0]) });
    seedOwed(owner.vendorId, 137_402);
    seedPayout(owner.vendorId, { from: "2026-01-05", to: "2026-01-11" }, 101_900, {
      sentAt: "2026-01-20T18:00:00Z",
    });
    await signedIn(context, await seedTeamMember(owner.vendorId, role, [locationId]));
    // The menu never offers it (D-167 Q3); the address typed in still answers in words.
    const week = page.waitForResponse((r) => r.url().endsWith(`${API}/getVendorEarnings`), LONG);
    await page.goto(`/${lang}`);
    await expect(page.getByText("Corner Market").filter({ visible: true }).first()).toBeVisible(
      LONG,
    );
    await expect(await menuItem(page, lang)).toHaveCount(0);
    await shot(page, `earnings-menu-${role}-${lang}`);
    // Home's own call for the week is answered first, so what is counted is this page's. A manager
    // keeps that week and nothing else (D-220).
    expect((await week).status()).toBe(role === "manager" ? 200 : 403);
    const calls = watchWallet(page);
    await page.goto(`/${lang}/earnings`);
    await expect(page.getByRole("heading", { name: t.ownerTitle })).toBeVisible(LONG);
    await expect(page.getByRole("region")).toHaveCount(0);
    await expect(page.getByRole("combobox")).toHaveCount(0);
    expect(calls).toEqual([["getVendorStatement", 403]]);
    await checks(page, csp);
    await shot(page, `earnings-${role}-${lang}`);
    // Asked for directly, the Worker refuses too, whatever the page does.
    const period = monthPeriod(months()[0], ZONE, Date.now());
    for (const [method, data] of [
      ["getVendorStatement", { period, format: "json" }],
      ["getVendorStatement", { period, format: "csv" }],
      ["listVendorPayouts", { page: { limit: 8 } }],
    ] as const) {
      const res = await page.request.post(`${API}/${method}`, {
        headers: { origin: baseURL ?? "" },
        data,
      });
      expect(res.status(), method).toBe(403);
      expect(await res.text()).not.toMatch(/128460|101900|Cents/);
    }
    // A way back that does not need the menu.
    await page
      .getByRole("link", { name: MESSAGES[lang].navHome })
      .filter({ visible: true })
      .last()
      .click();
    await expect(page).toHaveURL((url) => url.pathname === `/${lang}`);
  });
}

test("a store with no sales yet is told what will show here, and where to start (en)", async ({
  page,
  context,
}) => {
  const csp = await watchCsp(page);
  await openStore(context);
  await page.goto("/en/earnings");
  await expect(page.getByRole("heading", { name: en.newTitle })).toBeVisible(LONG);
  await expect(page.getByRole("region")).toHaveCount(0);
  await checks(page, csp);
  await shot(page, "earnings-new-en");
  const products = catalogueWords("en", "product", "store").title;
  await page.getByRole("link", { name: fill(en.goTo, { page: products }) }).click();
  await expect(page).toHaveURL((url) => url.pathname === "/en/catalogue");
  await expect(
    page.getByRole("heading", { name: catalogueWords("en", "product", "store").empty }),
  ).toBeVisible(LONG);
});

test("a service store with no sales yet, in French", async ({ page, context }) => {
  const csp = await watchCsp(page);
  await openStore(context, { storeName: "Studio Lavoie", kind: "service", category: "beauty" });
  await page.goto("/fr/earnings");
  await expect(page.getByRole("heading", { name: EARNINGS_TEXT.fr.newTitle })).toBeVisible(LONG);
  await checks(page, csp);
  await shot(page, "earnings-new-fr");
});

test("a store that sold before, with nothing this month and no payout, is not told it never sold", async ({
  page,
  context,
}) => {
  const { vendorId } = await openStore(context);
  seedSale(vendorId, 2_000, 100, { at: on(months()[1], "10") });
  seedRefund(vendorId, 1_900, on(months()[1], "11"));
  await page.goto("/en/earnings");
  await expect(
    page.getByText(fill(en.quietTitle, { month: monthText(months()[0], "en") })),
  ).toBeVisible(LONG);
  await expect(card(page, en.payouts)).toContainText(en.payoutsNone);
  await expect(page.getByRole("heading", { name: en.newTitle })).toHaveCount(0);
});

test("a store Hey Dovo paused still reads its earnings (D-047)", async ({ page, context }) => {
  const { vendorId } = await openStore(context, { status: "paused" });
  seedSale(vendorId, 10_000, 500, { at: on(months()[0]) });
  await page.goto("/en/earnings");
  await expect(await statementOf(page, "en", months()[0])).toContainText("$95.00", LONG);
});

test("a store not open yet is told when earnings start, and the wallet is not asked", async ({
  page,
  context,
}) => {
  const csp = await watchCsp(page);
  await openStore(context, { status: "under_review" });
  const calls = watchWallet(page);
  await page.goto("/en/earnings");
  await expect(page.getByRole("heading", { name: en.notOpenTitle })).toBeVisible(LONG);
  expect(calls).toEqual([]);
  await checks(page, csp);
  await shot(page, "earnings-not-open-en");
});

test("a store Hey Dovo turned down is told so, not to wait for its approval (en, fr)", async ({
  page,
  context,
}) => {
  const csp = await watchCsp(page);
  await openStore(context, { status: "rejected" });
  const calls = watchWallet(page);
  for (const lang of ["en", "fr"] as const) {
    const t = EARNINGS_TEXT[lang];
    await page.goto(`/${lang}/earnings`);
    await expect(
      page.getByRole("heading", { name: MESSAGES[lang].reviewTitle_rejected }),
    ).toBeVisible(LONG);
    await expect(page.getByRole("main")).toContainText(
      fill(t.rejectedBody, { email: SUPPORT_EMAIL }),
    );
    await expect(page.getByText(t.notOpenBody)).toHaveCount(0);
    await checks(page, csp);
    await shot(page, `earnings-rejected-${lang}`);
  }
  expect(calls).toEqual([]);
});

for (const [status, code] of [
  // The gateway's own 403 (a membership changed since the sign-in), stood in for: auth-security's
  // refusal behind it hangs across Wrangler's dev registry (applicant-fixes.spec.ts REFUSALS_HANG).
  [403, "FORBIDDEN"],
  // The wallet cannot read the store's timezone (D-220).
  [503, "UNAVAILABLE"],
] as const) {
  test(`a ${String(status)} that is not about the owner is a failure with a retry, never zeros`, async ({
    page,
    context,
  }) => {
    const { vendorId } = await openStore(context);
    seedSale(vendorId, 10_000, 500, { at: on(months()[0]) });
    await page.route("**/getVendorStatement", (route) =>
      route.fulfill({ status, json: { error: { code } } }),
    );
    const calls = watchWallet(page);
    await page.goto("/en/earnings");
    await expect(page.getByRole("heading", { name: en.failedTitle })).toBeVisible(LONG);
    expect(calls).toEqual([["getVendorStatement", status]]);
    await expect(page.getByText(en.ownerTitle)).toHaveCount(0);
    await expect(page.getByRole("main")).not.toContainText("$");
    await page.unroute("**/getVendorStatement");
    await page.getByRole("button", { name: MESSAGES.en.tryAgain }).click();
    await expect(await statementOf(page, "en", months()[0])).toContainText("$95.00", LONG);
  });
}

test("a page left open past the month's end shows the new month, without counting as activity", async ({
  page,
  context,
}) => {
  const { vendorId } = await openStore(context);
  const [now, before, oldest] = months();
  seedSale(vendorId, 10_000, 500, { at: on(now) });
  seedSale(vendorId, 20_000, 1_000, { at: on(before, "10") });
  // This browser's clock: the morning of the last day of the month before.
  await page.clock.install({ time: Date.parse(on(now)) - 86_400_000 });
  await page.goto("/en/earnings");
  await expect(await statementOf(page, "en", before)).toContainText("$190.00", LONG);
  const marks: (string | undefined)[] = [];
  page.on("request", (r) => {
    if (r.url().includes(API)) marks.push(r.headers()["x-vp-background"]);
  });
  await page.clock.fastForward("24:00:00");
  await expect(await statementOf(page, "en", now)).toContainText("$95.00", LONG);
  await expect(card(page, en.payouts)).toContainText(en.held, LONG);
  expect(marks).toEqual(["1", "1", "1"]);
  await page.getByRole("combobox", { name: en.month }).click();
  await expect(page.getByRole("option")).toHaveText(
    [now, before, oldest].map((m) => monthTitle(m, "en")),
  );
});

test("while it loads, what fails, and trying again", async ({ page, context }) => {
  const csp = await watchCsp(page);
  const { vendorId } = await openStore(context);
  const [now, before] = months();
  seedSale(vendorId, 10_000, 500, { at: on(now) });
  seedSale(vendorId, 20_000, 1_000, { at: on(before, "10") });
  seedPayout(vendorId, { from: "2026-01-05", to: "2026-01-11" }, 101_900, {
    sentAt: "2026-01-20T18:00:00Z",
  });
  const down = (route: Route) => route.abort();

  // The wallet slow, then unreachable: the whole page says so.
  let answer = (): void => undefined;
  const held = new Promise<void>((resolve) => {
    answer = resolve;
  });
  await page.route("**/getVendorStatement", async (route) => {
    await held;
    await route.abort();
  });
  await page.goto("/en/earnings");
  await expect(page.getByRole("status").filter({ hasText: en.loading })).toBeVisible(LONG);
  await expect(page.locator(".vp-sk").first()).toBeVisible();
  // The skeletons pulse for as long as they show, so they are held still to be measured.
  await page.evaluate(() => {
    for (const a of document.getAnimations()) a.pause();
  });
  await checks(page, csp);
  await shot(page, "earnings-loading-en");
  answer();
  await expect(page.getByRole("heading", { name: en.failedTitle })).toBeVisible(LONG);
  await checks(page, csp);
  await shot(page, "earnings-failed-en");

  // The statement back, the payouts slow, then not: the month shows, and only the payouts say so.
  await page.unroute("**/getVendorStatement");
  let refuse = (): void => undefined;
  const waiting = new Promise<void>((resolve) => {
    refuse = resolve;
  });
  await page.route("**/listVendorPayouts", async (route) => {
    await waiting;
    await route.abort();
  });
  await page.getByRole("button", { name: MESSAGES.en.tryAgain }).click();
  await expect(await statementOf(page, "en", now)).toContainText("$95.00", LONG);
  const payouts = card(page, en.payouts);
  await expect(payouts.getByText(en.payoutsLoading)).toBeAttached();
  await page.evaluate(() => {
    for (const a of document.getAnimations()) a.pause();
  });
  await checks(page, csp);
  refuse();
  await expect(payouts).toContainText(en.payoutsFailed);
  await expect(payouts).not.toContainText(en.payoutsNone);
  await checks(page, csp);
  await shot(page, "earnings-payouts-failed-en");
  await page.unroute("**/listVendorPayouts");
  await payouts.getByRole("button", { name: MESSAGES.en.tryAgain }).click();
  await expect(payouts).toContainText("$1,019.00", LONG);

  // A month that cannot be read keeps the page, and the next try shows it.
  await page.route("**/getVendorStatement", down);
  await pickMonth(page, "en", before);
  const earlier = await statementOf(page, "en", before);
  await expect(earlier).toContainText(
    fill(en.monthFailed, { month: monthText(before, "en") }),
    LONG,
  );
  await expect(earlier).not.toContainText("$95.00");
  await expect(payouts).toContainText("$1,019.00");
  await page.unroute("**/getVendorStatement");
  await earlier.getByRole("button", { name: MESSAGES.en.tryAgain }).click();
  await expect(earlier).toContainText("$190.00", LONG);

  // The file fails on its own, in words.
  await page.route("**/getVendorStatement", down);
  await earlier.getByRole("button", { name: en.download }).click();
  await expect(
    page.getByText(en.downloadFailed, { exact: true }).filter({ visible: true }),
  ).toBeVisible();
  await expect(earlier).toContainText("$190.00");
});

test("the last month picked wins, however late the others answer", async ({ page, context }) => {
  const { vendorId } = await openStore(context);
  const [now, before, oldest] = months();
  seedSale(vendorId, 10_000, 500, { at: on(now) });
  seedSale(vendorId, 20_000, 1_000, { at: on(before, "10") });
  seedSale(vendorId, 30_000, 1_500, { at: on(oldest, "10") });
  await page.goto("/en/earnings");
  await expect(await statementOf(page, "en", now)).toContainText("$95.00", LONG);
  const asked = watchAsked(page);
  let letGo = (): void => undefined;
  const slow = new Promise<void>((resolve) => {
    letGo = resolve;
  });
  await page.route("**/getVendorStatement", async (route) => {
    if ((route.request().postData() ?? "").includes(`${before}-01`)) await slow;
    await route.continue();
  });
  await pickMonth(page, "en", before);
  await pickMonth(page, "en", oldest);
  const last = await statementOf(page, "en", oldest);
  await expect(last).toContainText("$285.00", LONG);
  const late = page.waitForResponse((r) => r.url().endsWith("/getVendorStatement"));
  letGo();
  await late;
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 200)));
  await expect(last).toContainText("$285.00");
  await statementOf(page, "en", oldest);
  expect(asked).toEqual(["getVendorStatement", "getVendorStatement"]);
});

test("nothing is asked twice: not by itself, not by a double tap", async ({ page, context }) => {
  const { vendorId } = await openStore(context);
  const [now, before] = months();
  seedSale(vendorId, 10_000, 500, { at: on(now) });
  seedSale(vendorId, 20_000, 1_000, { at: on(before, "10") });
  seedPayout(vendorId, { from: "2026-01-05", to: "2026-01-11" }, 101_900, {
    sentAt: "2026-01-20T18:00:00Z",
  });
  await page.clock.install();
  const asked = watchAsked(page);
  let isDown = true;
  // Slow enough for the second tap to land while the first one's call is on its way.
  await page.route(`**${API}/*`, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 300));
    await (isDown ? route.abort() : route.continue());
  });
  const again = page.getByRole("button", { name: MESSAGES.en.tryAgain });
  await page.goto("/en/earnings");
  await expect(again).toBeVisible(LONG);
  expect(asked.splice(0)).toEqual(["getVendorStatement"]);

  // The whole page's "Try again": the statement once; once it is read, the balance and the payouts.
  await again.dblclick();
  await expect(again).toBeVisible(LONG);
  expect(asked.splice(0)).toEqual(["getVendorStatement"]);
  isDown = false;
  await again.dblclick();
  await expect(await statementOf(page, "en", now)).toContainText("$95.00", LONG);
  const payouts = card(page, en.payouts);
  await expect(payouts).toContainText("$1,019.00", LONG);
  expect(asked.splice(0).sort()).toEqual([
    "getVendorEarnings",
    "getVendorStatement",
    "listVendorPayouts",
  ]);

  // Left open: the menu's orders are read again as on every page, these figures never are.
  const orders: string[] = [];
  page.on("request", (r) => {
    if (r.url().endsWith("/listVendorOrders")) orders.push(r.url());
  });
  await page.clock.runFor("03:00");
  await expect.poll(() => orders.length).toBeGreaterThan(2);
  expect(asked).toEqual([]);

  // The month already showing, picked again.
  await pickMonth(page, "en", now);
  await expect(page.getByRole("option")).toHaveCount(0);
  expect(asked).toEqual([]);

  // A month that fails, and its own "Try again".
  isDown = true;
  await pickMonth(page, "en", before);
  const earlier = await statementOf(page, "en", before);
  await expect(earlier.getByRole("button", { name: MESSAGES.en.tryAgain })).toBeVisible(LONG);
  expect(asked.splice(0)).toEqual(["getVendorStatement"]);
  isDown = false;
  await earlier.getByRole("button", { name: MESSAGES.en.tryAgain }).dblclick();
  await expect(earlier).toContainText("$190.00", LONG);
  expect(asked.splice(0)).toEqual(["getVendorStatement"]);

  // The file.
  const downloading = page.waitForEvent("download");
  await earlier.getByRole("button", { name: en.download }).dblclick();
  await downloading;
  expect(asked.splice(0)).toEqual(["getVendorStatement"]);
});

for (const turn of ["newest", "oldest"] as const) {
  test(`the wallet's timezone, when this page has none, moves the ${turn} month with one more read`, async ({
    page,
    context,
  }) => {
    const { vendorId } = await openStore(context);
    const [now, before, oldest] = months();
    seedSale(vendorId, 10_000, 500, { at: on(now) });
    seedSale(vendorId, 20_000, 1_000, { at: on(before, "10") });
    await page.route("**/getVendor", async (route) => {
      const answer = await route.fetch();
      const body = (await answer.json()) as object;
      await route.fulfill({ response: answer, json: { ...body, locations: [] } });
    });
    // 02:00 UTC on the 1st is still the evening before at the store: now, or on its first day.
    if (turn === "newest") {
      await page.clock.install({ time: Date.parse(`${now}-01T02:00:00Z`) });
    } else {
      setStoreSince(vendorId, `${oldest}-01T02:00:00Z`);
      await page.clock.install();
    }
    const asked = watchAsked(page);
    await page.goto("/en/earnings");
    const [shown, sum] = turn === "newest" ? [before, "$190.00"] : [now, "$95.00"];
    await expect(await statementOf(page, "en", shown)).toContainText(sum, LONG);
    await expect(card(page, en.payouts)).toContainText(en.held, LONG);
    await page.clock.runFor("01:00");
    expect(asked).toHaveLength(4);
    expect(asked.slice(0, 2)).toEqual(["getVendorStatement", "getVendorStatement"]);
    expect(asked.slice(2).sort()).toEqual(["getVendorEarnings", "listVendorPayouts"]);
  });
}

test("the page's server HTML has no style attribute (CSP)", async ({ page, context }) => {
  await openStore(context);
  for (const lang of ["en", "fr"]) {
    const answer = await page.request.get(`/${lang}/earnings`);
    expect(answer.status()).toBe(200);
    expect(await answer.text()).not.toMatch(/<[^>]+\sstyle="/);
  }
});
