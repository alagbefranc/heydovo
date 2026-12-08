import { type Page, expect, test } from "@playwright/test";

import { expectAccessible, expectNoBlue, expectNoCspViolations, watchCsp } from "../e2e/helpers";
import { MESSAGES, fill } from "../src/lib/i18n";
import { portalOf } from "../src/lib/setup";
import { timeLabel } from "../src/lib/steps";
import { seedVendorPerson } from "./db";
import { expectScreenFits } from "./fits";
import { asOwnClient, signedIn } from "./stack";

/**
 * Get started steps 2 to 4 on the real stack (D-189): a store under review of each niche signs in,
 * opens "Where and when" from Get started, fills both screens, then the catalogue, then sees the
 * payouts step; every screen fits 1440×900 and 390×844 with the footer last, passes axe and shows no
 * blue, in English (and the appointments run in French). Steps 2 and 3 have no route an applicant
 * can use yet, so nothing is sent: the answers are kept on this device and Get started says so.
 * With E2E_SHOTS_DIR set (a folder outside the repo) each screen is also photographed.
 */

test.skip(process.env["E2E_REAL_SKIP"] !== undefined, process.env["E2E_REAL_SKIP"] ?? "");

test.beforeEach(async ({ context }, info) => {
  await asOwnClient(context, info.testId);
});

const dir = process.env["E2E_SHOTS_DIR"];

/** Once the motion has stopped and every visible picture has decoded. */
const settled = (page: Page) =>
  page.waitForFunction(
    () =>
      document.getAnimations().every((a) => a.playState !== "running") &&
      [...document.images]
        .filter((img) => img.checkVisibility())
        .every((img) => img.complete && img.naturalWidth > 0),
  );

const RUNS = [
  { lang: "en", group: "grocer", kind: "product", category: "groceries", name: "Lavoie Market" },
  { lang: "en", group: "restaurant", kind: "product", category: "restaurant", name: "Pho Corner" },
  {
    lang: "en",
    group: "home",
    kind: "service",
    category: "home_services",
    name: "Lavoie Plumbing",
  },
  { lang: "en", group: "beauty", kind: "service", category: "beauty", name: "Studio Lavoie" },
  { lang: "fr", group: "beauty", kind: "service", category: "beauty", name: "Salon Lavoie" },
] as const;

const ITEMS = {
  grocer: ["Basmati rice, 2 kg", "Plantains"],
  restaurant: ["Pho tai", "Spring rolls"],
  home: ["Fix a leaking tap", "Unclog a drain"],
  beauty: ["Gel manicure", "Haircut"],
} as const;

for (const run of RUNS) {
  const t = MESSAGES[run.lang];
  const portal = portalOf(run.group);

  test(`steps 2 to 4 for a ${run.group} (${run.lang})`, async ({ page, context }, info) => {
    const csp = await watchCsp(page);
    const shot = async (name: string, fullPage = false): Promise<void> => {
      if (dir === undefined) return;
      // No hover left from the last click on the picture.
      await page.mouse.move(0, 0);
      await settled(page);
      await page.screenshot({
        path: `${dir}/s3-${run.group}-${name}-${run.lang}-${info.project.name}.png`,
        fullPage,
      });
    };
    // Nothing but the niche's read is sent while steps 2 to 4 have no route (D-189).
    const sent: string[] = [];
    page.on("request", (r) => {
      const path = new URL(r.url()).pathname;
      if (path.startsWith("/api/") && !path.endsWith("/getVendor")) sent.push(path);
    });
    const check = async (): Promise<void> => {
      await expectScreenFits(page);
      await expectAccessible(page);
      await expectNoBlue(page);
    };

    await signedIn(
      context,
      await seedVendorPerson({
        storeName: run.name,
        status: "under_review",
        kind: run.kind,
        category: run.category,
      }),
    );
    await page.goto(`/${run.lang}`);
    // "Where and when" is the one next step, its pill in lime.
    await page.getByRole("link", { name: t.cta_where }).click({ timeout: 30_000 });

    // 2a: how customers get it, or where the work happens; the niche's switches start on.
    await expect(page.getByRole("heading", { level: 1, name: t[portal.waysTitle] })).toBeVisible({
      timeout: 30_000,
    });
    await expect(
      page.getByRole("progressbar", { name: fill(t.wizProgress, { n: "3", total: "6" }) }),
    ).toBeVisible();
    for (const way of portal.ways) {
      await expect(page.getByRole("switch", { name: t[`way_${way}`] })).toBeChecked({
        checked: portal.waysOn.includes(way),
      });
    }
    await expect(page.getByRole("combobox", { name: t.prepLabel })).toHaveCount(
      portal.prep ? 1 : 0,
    );
    await expect(page.getByRole("combobox", { name: t.travelLabel })).toHaveCount(
      portal.waysOn.includes("theirs") ? 1 : 0,
    );
    await page.waitForLoadState("networkidle");
    await check();
    await shot("2a");
    for (const way of portal.waysOn)
      await page.getByRole("switch", { name: t[`way_${way}`] }).click();
    await page.getByRole("button", { name: t.next }).click();
    await expect(page.getByText(t.errWays).first()).toBeVisible();
    await check();
    await shot("2a-errors");
    await page.getByRole("switch", { name: t[`way_${portal.ways[0]}`] }).click();
    await page.getByRole("button", { name: t.next }).click();

    // 2b: the hours; Monday closing before it opens is refused, then fixed; Back keeps them.
    await expect(page.getByRole("heading", { level: 1, name: t[portal.hoursTitle] })).toBeVisible();
    await expect(
      page.getByRole("progressbar", { name: fill(t.wizProgress, { n: "4", total: "6" }) }),
    ).toBeVisible();
    await check();
    await shot("2b");
    const monday = fill(t.closesLabel, { day: t.day_1 });
    await page.getByRole("combobox", { name: monday }).click();
    await page.getByRole("option", { name: timeLabel(run.lang, "08:00"), exact: true }).click();
    await page.getByRole("button", { name: t.next }).click();
    await expect(page.getByText(t.errHoursOrder).first()).toBeVisible();
    await check();
    await shot("2b-errors");
    await page.getByRole("combobox", { name: monday }).click();
    await page.getByRole("option", { name: timeLabel(run.lang, "17:00"), exact: true }).click();
    await page.getByRole("checkbox", { name: t.day_0 }).click();
    await page.getByRole("button", { name: t.back }).click();
    await expect(page.getByRole("heading", { level: 1, name: t[portal.waysTitle] })).toBeVisible();
    await page.getByRole("button", { name: t.next }).click();
    await expect(page.getByRole("checkbox", { name: t.day_0 })).toBeChecked();
    await page.getByRole("button", { name: t.next }).click();

    // Kept on this device, and the success screen says so; the next step is the catalogue.
    await expect(page.getByRole("heading", { level: 1, name: t.savedTitle })).toBeVisible();
    await expect(page.getByText(t.savedToast, { exact: true })).toBeVisible();
    const where = await page.evaluate(() => localStorage.getItem("vp-draft-where"));
    expect(JSON.parse(where ?? "{}")).toMatchObject({
      ways: [portal.ways[0]],
      hours: expect.arrayContaining([
        { weekday: 1, open: true, opens: "09:00", closes: "17:00" },
        { weekday: 0, open: true, opens: "09:00", closes: "18:00" },
      ]),
    });
    await expectAccessible(page);
    await expectNoBlue(page);
    await shot("2-done");
    await page.getByRole("link", { name: t[portal.copy.catalogue.cta] }).click();

    // 3: the catalogue; Next with nothing added, then a wrong price, then two items, one removed.
    await expect(
      page.getByRole("heading", { level: 1, name: t[portal.copy.catalogue.cta] }),
    ).toBeVisible({ timeout: 30_000 });
    await expect(
      page.getByRole("progressbar", { name: fill(t.wizProgress, { n: "5", total: "6" }) }),
    ).toBeVisible();
    await expect(page.getByRole("combobox", { name: t.durationLabel })).toHaveCount(
      portal.duration ? 1 : 0,
    );
    await page.waitForLoadState("networkidle");
    await check();
    await shot("3");
    await page.getByRole("button", { name: t.next }).click();
    await expect(page.getByText(t.errNoItems).first()).toBeVisible();
    const [first, second] = ITEMS[run.group];
    await page.getByLabel(t[portal.itemName]).fill(first);
    await page.getByLabel(t.priceLabel).fill("abc");
    await page.getByRole("button", { name: t.add, exact: true }).click();
    await expect(page.getByText(t.errPrice).first()).toBeVisible();
    await check();
    await shot("3-errors");
    await page.getByLabel(t.priceLabel).fill(run.lang === "fr" ? "12,50" : "12.50");
    await page.getByRole("button", { name: t.add, exact: true }).click();
    await page.getByLabel(t[portal.itemName]).fill(second);
    await page.getByLabel(t.priceLabel).fill("8");
    // Enter in a half-typed item adds it, as the Add pill does.
    await page.getByLabel(t.priceLabel).press("Enter");
    await expect(page.getByRole("listitem")).toHaveCount(2);
    await check();
    await shot("3-filled");
    await page.getByRole("button", { name: fill(t.removeItem, { name: second }) }).click();
    await expect(page.getByRole("listitem")).toHaveCount(1);
    await page.getByRole("button", { name: t.next }).click();
    await expect(page.getByRole("heading", { level: 1, name: t.savedTitle })).toBeVisible();
    const catalogue = await page.evaluate(() => localStorage.getItem("vp-draft-catalogue"));
    expect(JSON.parse(catalogue ?? "{}")).toEqual({
      items: [{ name: first, priceCents: 1250, ...(portal.duration ? { minutes: 60 } : {}) }],
    });
    await shot("3-done");
    await page.getByRole("link", { name: t.cta_payouts }).click();

    // 4: getting paid, the Stripe hand-off shown as opening soon.
    await expect(page.getByRole("heading", { level: 1, name: t.payoutsTitle })).toBeVisible({
      timeout: 30_000,
    });
    await expect(
      page.getByRole("progressbar", { name: fill(t.wizProgress, { n: "6", total: "6" }) }),
    ).toBeVisible();
    await expect(page.getByRole("note")).toContainText(t.payoutsSoonTitle);
    await expect(page.getByRole("button", { name: t.payoutsButton })).toBeDisabled();
    await page.waitForLoadState("networkidle");
    await check();
    await shot("4");

    // Home: steps 2 and 3 kept on this device (not done), payouts the one next step.
    await page.getByRole("link", { name: t.back }).click();
    await expect(page.getByText(fill(t.progressDone, { done: "1", total: "4" }))).toBeVisible({
      timeout: 30_000,
    });
    await expect(page.getByText(t.savedCard, { exact: true })).toHaveCount(2);
    await expect(page.getByRole("link", { name: t.cta_edit })).toHaveCount(2);
    await expect(page.getByRole("link", { name: t.cta_payouts })).toBeVisible();
    await expect(page.getByText(t.nextStep)).toHaveCount(1);
    await expectAccessible(page);
    await expectNoBlue(page);
    await shot("home", true);
    expect(sent).toEqual([]);
    await expectNoCspViolations(page, csp);
  });
}
