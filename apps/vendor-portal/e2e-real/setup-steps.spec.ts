import { type Page, expect, test } from "@playwright/test";

import {
  expectAccessible,
  expectNoBlue,
  expectNoCspViolations,
  stepOf,
  watchCsp,
} from "../e2e/helpers";
import { MESSAGES, fill } from "../src/lib/i18n";
import { SETUP_LINK } from "../src/lib/payouts";
import { portalOf } from "../src/lib/setup";
import { defaultWhere, earnsCents, priceLabel, rateLabel, wizardProgress } from "../src/lib/steps";
import { seedVendorPerson, sql } from "./db";
import { expectScreenFits } from "./fits";
import { asOwnClient, signedIn } from "./stack";

/**
 * Get started steps 2 to 4 on the real stack (D-189): a store under review of each niche signs in,
 * opens "Where and when" from Get started, fills both screens, then the catalogue, then sees the
 * payouts step; every screen fits 1440×900 and 390×844 with the footer last, passes axe and shows no
 * blue, in English (and the appointments run in French). Step 2 is saved to the store through the
 * real gateway and vendor-service (D-191: the row checked in Postgres, the form read back after a
 * reload, the device copy gone); step 3 has no route an applicant can use yet, so it is kept on
 * this device and Get started says so.
 * With E2E_SHOTS_DIR set (a folder outside the repo) each screen is also photographed.
 */

test.skip(process.env["E2E_REAL_SKIP"] !== undefined, process.env["E2E_REAL_SKIP"] ?? "");
// Five screens checked with axe each, a save, Postgres reads and a reload: past the suite's 90 s.
test.setTimeout(180_000);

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

/** An Astryx TimeInput, its typed field on every device: it takes "HH:MM"; Tab commits it. */
async function setTime(page: Page, label: string, time: string): Promise<void> {
  const box = page.getByLabel(label, { exact: true });
  await box.fill(time);
  await box.press("Tab");
}

/** What the typed field shows for a time: en-CA's "5:00 p.m.", fr-CA's "17 h 00". */
async function expectTime(page: Page, label: string, time: string, lang: "en" | "fr") {
  const [h = 0, m = 0] = time.split(":").map(Number);
  const mm = String(m).padStart(2, "0");
  // Compare normalised strings, not a regex built at run time (Semgrep detect-non-literal-regexp).
  const want =
    lang === "fr"
      ? `${String(h).padStart(2, "0")}:${mm}`
      : `${h % 12 === 0 ? 12 : h % 12}:${mm}${h < 12 ? "am" : "pm"}`;
  const norm = (v: string) =>
    lang === "fr" ? v.replace(/\s*h\s*/, ":").trim() : v.toLowerCase().replace(/[\s.]/g, "");
  await expect
    .poll(async () => norm(await page.getByLabel(label, { exact: true }).inputValue()))
    .toBe(want);
}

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
  // The segmented line's name for a screen; service vendors count the licence card too (D-196).
  const bar = (step: "where" | "catalogue" | "payouts", screen: number) => {
    const { n, total } = wizardProgress(run.group, step, screen);
    return fill(t.wizProgress, { n: String(n), total: String(total) });
  };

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
    // Besides the niche's read, only step 2's read and save are sent (D-189, D-191).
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

    const person = await seedVendorPerson({
      storeName: run.name,
      status: "under_review",
      kind: run.kind,
      category: run.category,
    });
    await signedIn(context, person);
    await page.goto(`/${run.lang}`);
    // "Where and when" is the one next step, its pill in lime.
    await page.getByRole("link", { name: t.cta_where }).click({ timeout: 30_000 });

    // 2a: how customers get it, or where the work happens; the niche's switches start on.
    await expect(page.getByRole("heading", { level: 1, name: t[portal.waysTitle] })).toBeVisible({
      timeout: 30_000,
    });
    await expect(page.getByRole("progressbar", { name: bar("where", 0) })).toBeVisible();
    for (const way of portal.ways) {
      await expect(page.getByRole("switch", { name: t[`way_${way}`] })).toBeChecked({
        checked: portal.waysOn.includes(way),
      });
    }
    await expect(page.getByRole("spinbutton", { name: t.prepLabel })).toHaveCount(
      portal.prep ? 1 : 0,
    );
    await expect(page.getByRole("spinbutton", { name: t.travelLabel })).toHaveCount(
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
    await expect(page.getByRole("progressbar", { name: bar("where", 1) })).toBeVisible();
    await check();
    await shot("2b");
    const monday = fill(t.closesLabel, { day: t.day_1 });
    await setTime(page, monday, "08:00");
    await page.getByRole("button", { name: t.next }).click();
    await expect(page.getByText(t.errHoursOrder).first()).toBeVisible();
    await check();
    await shot("2b-errors");
    await setTime(page, monday, "17:00");
    await page.getByRole("checkbox", { name: t.day_0 }).click();
    await page.getByRole("button", { name: t.back }).click();
    await expect(page.getByRole("heading", { level: 1, name: t[portal.waysTitle] })).toBeVisible();
    await page.getByRole("button", { name: t.next }).click();
    await expect(page.getByRole("checkbox", { name: t.day_0 })).toBeChecked();
    await page.getByRole("button", { name: t.next }).click();

    // Saved to the store (D-191): the success screen and its toast; the row in Postgres as
    // saveSetup wrote it, for the session's store; nothing left on this device.
    await expect(page.getByRole("heading", { level: 1, name: t.doneTitle })).toBeVisible({
      timeout: 30_000,
    });
    await expect(page.getByText(t.where_toast, { exact: true })).toBeVisible();
    expect(await page.evaluate(() => localStorage.getItem("vp-draft-where"))).toBeNull();
    const way = portal.ways[0];
    const base = defaultWhere(portal);
    expect(
      sql(`select pickup_enabled, delivery_enabled, service_places, prep_minutes, travel_radius_m
             from vendors.vendor_locations where vendor_id = '${person.vendorId}'`),
    ).toBe(
      [
        way === "pickup" ? "t" : "f",
        way === "delivery" ? "t" : "f",
        way === "yours" ? "{vendor_place}" : way === "theirs" ? "{customer_place}" : "{}",
        portal.prep ? String(base.prepMinutes) : "",
        way === "theirs" ? String((base.travelKm ?? 0) * 1000) : "",
      ].join("|"),
    );
    expect(
      sql(`select string_agg(h.weekday || ' ' || to_char(h.opens, 'HH24:MI') || '-' ||
                  to_char(h.closes, 'HH24:MI'), ',' order by h.weekday)
             from vendors.vendor_hours h join vendors.vendor_locations l on l.id = h.location_id
            where l.vendor_id = '${person.vendorId}'`),
    ).toBe(
      "0 09:00-18:00,1 09:00-17:00,2 09:00-18:00,3 09:00-18:00,4 09:00-18:00,5 09:00-18:00,6 09:00-18:00",
    );
    await expectAccessible(page);
    await expectNoBlue(page);
    await shot("2-done");

    // A reload opens the form on the store's answer, with the note that it is saved.
    await page.reload();
    await expect(page.getByRole("heading", { level: 1, name: t[portal.waysTitle] })).toBeVisible({
      timeout: 30_000,
    });
    await expect(page.getByText(t.where_on_store)).toBeVisible();
    for (const w of portal.ways) {
      await expect(page.getByRole("switch", { name: t[`way_${w}`] })).toBeChecked({
        checked: w === way,
      });
    }
    await check();
    await shot("2a-saved");
    await page.getByRole("button", { name: t.next }).click();
    await expect(page.getByRole("checkbox", { name: t.day_0 })).toBeChecked();
    await expectTime(page, monday, "17:00", run.lang);
    await page.goto(`/${run.lang}/setup/catalogue`);

    // 3: the catalogue; Next with nothing added, then a wrong price, then two items, one removed.
    await expect(
      page.getByRole("heading", { level: 1, name: t[portal.copy.catalogue.cta] }),
    ).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole("progressbar", { name: bar("catalogue", 0) })).toBeVisible();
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
    const price = page.getByRole("textbox", { name: t.priceLabel });
    await price.fill("abc");
    await page.getByRole("button", { name: t.add, exact: true }).click();
    await expect(page.getByText(t.errPrice).first()).toBeVisible();
    await check();
    await shot("3-errors");
    await price.fill(run.lang === "fr" ? "12,50" : "12.50");
    // One line of fields: the "$" and the length are as tall as the price they stand beside.
    const heights = await page
      .locator(".vp-item-row")
      .locator(".astryx-text-input, .astryx-input-group-text, .astryx-selector")
      .evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().height)));
    expect(heights.length).toBe(run.kind === "service" ? 3 : 2);
    expect(new Set(heights)).toEqual(new Set([48]));
    // What they keep of it, at the standard rate (5% products, 8% services).
    await expect(
      page.getByText(
        fill(t.earnLine, {
          amount: priceLabel(run.lang, earnsCents(1250, run.kind)),
          rate: rateLabel(run.lang, run.kind),
        }),
      ),
    ).toBeVisible();
    await page.getByRole("button", { name: t.add, exact: true }).click();
    await page.getByLabel(t[portal.itemName]).fill(second);
    await price.fill("8");
    // Enter in a half-typed item adds it, as the Add pill does.
    await price.press("Enter");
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

    // 4: getting paid, with the way to Stripe (pressed in e2e/payouts.spec.ts and step-up.spec.ts).
    await expect(page.getByRole("heading", { level: 1, name: t.payoutsTitle })).toBeVisible({
      timeout: 30_000,
    });
    await expect(page.getByRole("progressbar", { name: bar("payouts", 0) })).toBeVisible();
    await expect(page.getByText(t.payoutsStripeOnly)).toBeVisible();
    await expect(page.getByRole("note")).toHaveCount(0);
    await expect(page.getByRole("button", { name: t.payoutsButton })).toBeEnabled();
    await page.waitForLoadState("networkidle");
    await check();
    await shot("4");

    // Home: step 2 done from the store's answer, step 3 kept on this device, payouts next.
    await page.getByRole("link", { name: t.back }).click();
    await expect(
      page.getByText(fill(t.progressDone, { done: "2", total: String(portal.cards.length) })),
    ).toBeVisible({
      timeout: 30_000,
    });
    await expect(page.getByText(t.savedCard, { exact: true })).toHaveCount(1);
    await expect(page.getByRole("link", { name: t.cta_edit })).toHaveCount(1);
    // Kept is not done: in the setup list only the two done steps say so (Astryx's hidden word).
    const doneWord = run.lang === "en" ? "completed" : "terminé";
    const setup = page.getByRole("list", { name: t.step_progress });
    await expect(setup.getByRole("listitem").filter({ hasText: doneWord })).toHaveCount(2);
    await expect(stepOf(page, t[portal.copy.catalogue.title])).not.toContainText(doneWord);
    await expect(page.getByRole("link", { name: t.cta_payouts })).toBeVisible();
    await expect(page.locator(".vp-step.is-next")).toHaveCount(1);
    await expectAccessible(page);
    await expectNoBlue(page);
    await shot("home", true);
    // One save, and nothing for the catalogue. The rest are reads: getSetup, and where the bank
    // set-up stands, once each time Home or step 4 opened (D-256): never a link to Stripe.
    const isRead = (p: string): boolean => p === "/api/vendor-service/getSetup" || p === SETUP_LINK;
    expect(sent.filter((p) => !isRead(p))).toEqual(["/api/vendor-service/saveSetup"]);
    expect(sent.filter((p) => p === SETUP_LINK)).toHaveLength(3);
    await expectNoCspViolations(page, csp);
  });
}

test("Save and exit keeps a changed step on this device, and an untouched one not at all", async ({
  page,
  context,
}) => {
  const t = MESSAGES.en;
  await signedIn(
    context,
    await seedVendorPerson({
      storeName: "Pho Corner",
      status: "under_review",
      kind: "product",
      category: "restaurant",
    }),
  );
  const exit = page.getByRole("button", { name: t.saveExit });
  const kept = (key: string) => page.evaluate((k) => localStorage.getItem(k), key);
  const open = async (path: string, title: string): Promise<void> => {
    await page.goto(`/en/setup/${path}`);
    await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible({
      timeout: 30_000,
    });
  };

  await open("where", t.waysTitle_order);
  await exit.click();
  await expect(page).toHaveURL((url) => url.pathname === "/en");
  expect(await kept("vp-draft-where")).toBeNull();

  await open("where", t.waysTitle_order);
  await page.getByRole("switch", { name: t.way_delivery }).click();
  await exit.click();
  await expect(page).toHaveURL((url) => url.pathname === "/en");
  // Left halfway, it is still the one next step, not a step kept.
  await expect(page.locator(".vp-step.is-next a")).toHaveAttribute("href", "/en/setup/where", {
    timeout: 30_000,
  });
  await expect(page.getByText(t.savedCard, { exact: true })).toHaveCount(0);
  await open("where", t.waysTitle_order);
  await expect(page.getByText(t.where_kept)).toBeVisible();
  await expect(page.getByRole("switch", { name: t.way_delivery })).toBeChecked({ checked: false });

  // A finished dish still in the form is kept; a half-typed one is not.
  await open("catalogue", t.offer_food_cta);
  await page.getByLabel(t.itemName_dish).fill("Pho tai");
  await page.getByRole("textbox", { name: t.priceLabel }).fill("14.50");
  await exit.click();
  await expect(page).toHaveURL((url) => url.pathname === "/en");
  await open("catalogue", t.offer_food_cta);
  await expect(page.getByRole("listitem")).toHaveCount(1);
  await page.getByLabel(t.itemName_dish).fill("Spring rolls");
  await exit.click();
  await expect(page).toHaveURL((url) => url.pathname === "/en");
  expect(JSON.parse((await kept("vp-draft-catalogue")) ?? "{}")).toEqual({
    items: [{ name: "Pho tai", priceCents: 1450 }],
  });
});

// The CSP (style-src 'self') blocks every style attribute in server HTML: Astryx parts that write
// one (ProgressBar's fill, Skeleton, Avatar, TimeInput, NumberInput) render only once mounted.
test("no page sends a style attribute in its server HTML", async ({ page, context }) => {
  await signedIn(
    context,
    await seedVendorPerson({
      storeName: "Pho Corner",
      status: "under_review",
      kind: "product",
      category: "restaurant",
    }),
  );
  for (const path of [
    "",
    "/setup",
    "/setup/business",
    "/setup/where",
    "/setup/catalogue",
    "/setup/payouts",
  ]) {
    for (const lang of ["en", "fr"]) {
      const answer = await page.request.get(`/${lang}${path}`);
      expect(answer.status()).toBe(200);
      expect(await answer.text()).not.toMatch(/<[^>]+\sstyle="/);
    }
  }
});
