import { type Page, expect, test } from "@playwright/test";

import {
  expectAccessible,
  expectErrorUnder,
  expectNoBlue,
  expectNoCspViolations,
  watchCsp,
} from "../e2e/helpers";
import { MESSAGES, fill } from "../src/lib/i18n";
import { seedApplicant, seedVendorPerson, sql } from "./db";
import { asOwnClient, signedIn } from "./stack";

/**
 * Slice 2 on the real stack (D-180): the GlossGenius shell, Get started before approval, and step 1
 * ("Your business") sent to vendor-service `apply` through the real gateway (Turnstile's test
 * keys), at 390 and 1440 px, in English and French.
 */

test.skip(process.env["E2E_REAL_SKIP"] !== undefined, process.env["E2E_REAL_SKIP"] ?? "");

test.beforeEach(async ({ context }, info) => {
  await asOwnClient(context, info.testId);
});

const isPhone = (page: Page) => (page.viewportSize()?.width ?? 0) < 768;

/**
 * A wizard screen fits the screen (900 px at 1440, 844 px on the phone) and its footer is the last
 * thing in the card: its top below the last field's bottom, so no field hides under it.
 */
async function expectScreenFits(page: Page): Promise<void> {
  const [lastField, foot, overflow] = await page.evaluate(() => {
    const fields = [...document.querySelectorAll("#main input:not([type=hidden]), #main button")]
      .filter((el) => el.checkVisibility())
      .map((el) => el.getBoundingClientRect().bottom + window.scrollY);
    const footer = document.querySelector("form footer")?.getBoundingClientRect().top ?? 0;
    return [
      Math.max(...fields),
      footer + window.scrollY,
      document.documentElement.scrollHeight - window.innerHeight,
    ];
  });
  expect(foot).toBeGreaterThanOrEqual(lastField);
  expect(overflow).toBeLessThanOrEqual(0);
}

/**
 * REFUSALS_HANG (as in apps/secure-pages): a refusal a Worker throws (auth-security's FORBIDDEN for
 * a token with no store, vendor-service's NOT_FOUND for no application) does not come back across
 * Wrangler's local dev registry between separate sessions; the call hangs and the gateway answers
 * UNAVAILABLE. Home before any application rests on those two refusals, so it cannot run here.
 */
const REFUSALS_HANG =
  "a refusal thrown across Wrangler's dev registry hangs and comes back UNAVAILABLE (secure-pages' REFUSALS_HANG)";

test.fixme(`an applicant who has not applied sees Get started with nothing done (${REFUSALS_HANG})`, async ({
  page,
  context,
}) => {
  const t = MESSAGES.en;
  await signedIn(context, await seedApplicant());
  await page.goto("/en");
  await expect(page.getByRole("heading", { level: 1, name: t.homeWelcome })).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.getByText(fill(t.progressDone, { done: "0", total: "4" }))).toBeVisible();
  await expect(page.getByText(t.app_none, { exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: t.cta_business })).toHaveCount(1);
});

// The answer routes the vendor (src/lib/setup.ts portalOf): a restaurant in English, a salon in
// French, each sent through the real gateway and read back on Get started.
const RUNS = [
  { lang: "en", group: "restaurant", kind: "product", offer: "offer_food", soon: false },
  { lang: "fr", group: "beauty", kind: "service", offer: "offer_appointments", soon: true },
] as const;

for (const run of RUNS) {
  const t = MESSAGES[run.lang];

  test(`an applicant sends step 1 and gets the portal of their answer (${run.group}, ${run.lang})`, async ({
    page,
    context,
  }) => {
    const csp = await watchCsp(page);
    const person = await seedApplicant();
    await signedIn(context, person);
    await page.goto(`/${run.lang}/setup/business`);
    await expect(page.getByRole("heading", { level: 1, name: t.wizTitle })).toBeVisible({
      timeout: 30_000,
    });
    await expect(page.getByText(t.wizLabel)).toBeVisible();
    await expect(
      page.getByRole("progressbar", { name: fill(t.wizProgress, { n: "1", total: "5" }) }),
    ).toBeVisible();
    await expectScreenFits(page);
    // The portrait beside the form on a wide screen (the grocer before an answer), none on
    // the phone.
    await expect(page.getByRole("img", { name: t.alt_hero_grocer })).toHaveCount(
      isPhone(page) ? 0 : 1,
    );
    await page.waitForLoadState("networkidle");
    // The phone never downloads the portrait it does not show (a cheap Android on 4G).
    const heroFetched = await page.evaluate(() =>
      performance.getEntriesByType("resource").some((e) => e.name.includes("/setup/hero/")),
    );
    expect(heroFetched).toBe(!isPhone(page));

    // Next with nothing filled: each field says what it needs, and nothing is sent.
    let applies = 0;
    page.on("request", (r) => {
      if (r.url().endsWith("/api/vendor-service/apply")) applies += 1;
    });
    await page.getByRole("button", { name: t.next }).click();
    await expect(page.getByText(t.errGroup)).toBeVisible();
    await expectErrorUnder(
      page.getByLabel(t.displayNameLabel),
      page.getByText(t.errRequired).first(),
    );
    // Step 1a asks only its own fields; the address is the next screen.
    await expect(page.getByText(t.errProvince, { exact: true })).toHaveCount(0);
    expect(applies).toBe(0);
    await expectAccessible(page);
    await expectNoBlue(page);

    await page.getByRole("button", { name: t[`group_${run.group}`] }).click();
    await page.getByLabel(t.displayNameLabel).fill("Lavoie");
    await page.getByLabel(t.legalNameLabel).fill("Lavoie Inc.");
    await expectScreenFits(page);
    await page.getByRole("button", { name: t.next }).click();

    // Step 1b, where you are: Back keeps 1a's answers; nothing is sent until 1b's Next.
    await expect(page.getByRole("heading", { level: 1, name: t.wizWhereTitle })).toBeVisible();
    await expect(
      page.getByRole("progressbar", { name: fill(t.wizProgress, { n: "2", total: "5" }) }),
    ).toBeVisible();
    await page.getByRole("button", { name: t.back }).click();
    await expect(page.getByLabel(t.legalNameLabel)).toHaveValue("Lavoie Inc.");
    await page.getByRole("button", { name: t.next }).click();
    await expect(page.getByRole("heading", { level: 1, name: t.wizWhereTitle })).toBeVisible();
    await page.getByRole("button", { name: t.next }).click();
    await expect(page.getByText(t.errProvince, { exact: true })).toBeVisible();
    await expectScreenFits(page);
    expect(applies).toBe(0);
    await expectAccessible(page);
    await page.getByLabel(t.line1Label).fill("1 Main St");
    await page.getByLabel(t.cityLabel).fill("Winnipeg");
    await page.getByRole("combobox", { name: t.provinceLabel }).click();
    await page.getByRole("option", { name: t.prov_MB }).click();
    await page.getByLabel(t.postalCodeLabel).fill("r3c1a1");
    await page.getByRole("button", { name: t.next }).click();

    // The success screen, with the saved toast; the row as apply wrote it.
    await expect(page.getByRole("heading", { level: 1, name: t.doneTitle })).toBeVisible({
      timeout: 30_000,
    });
    await expect(page.getByText(t.toastSaved)).toBeVisible();
    expect(applies).toBe(1);
    expect(
      sql(
        `select v.status || '|' || v.kind || '|' || l.postal_code || '|' || l.timezone
           from vendors.vendors v join vendors.vendor_locations l on l.vendor_id = v.id
           join vendors.vendor_staff s on s.vendor_id = v.id
          where s.auth_user_id = '${person.userId}' and s.role = 'owner'`,
      ),
    ).toBe(`applied|${run.kind}|R3C 1A1|America/Winnipeg`);
    await expectAccessible(page);
    await expectNoBlue(page);

    // Back home: step 1 done, under review, and the cards of their niche.
    await page.getByRole("link", { name: t.doneButton }).click();
    await expect(page.getByText(fill(t.progressDone, { done: "1", total: "4" }))).toBeVisible({
      timeout: 30_000,
    });
    await expect(page.getByText(t.allSet).first()).toBeVisible();
    await expect(page.getByText(t.app_review, { exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: t[run.offer] })).toBeVisible();
    await expect(page.getByRole("note")).toHaveCount(run.soon ? 1 : 0);
    // The one next step is the first open card ("Where and when"), its pill in lime.
    await expect(page.getByText(t.nextStep)).toHaveCount(1);
    if (isPhone(page)) {
      const bar = page.getByRole("navigation", { name: t.navMenu });
      await expect(bar.getByRole("link", { name: t.navHome })).toBeVisible();
      await expect(bar.getByRole("button", { name: t.navMore })).toBeVisible();
    } else {
      const side = page.getByRole("navigation", { name: t.navLabel });
      await expect(side.getByRole("link", { name: t.navGetStarted })).toBeVisible();
    }
    await expectAccessible(page);
    await expectNoBlue(page);
    await expectNoCspViolations(page, csp);
  });
}

test("Skip this step and Back go home without sending anything", async ({ page, context }) => {
  await signedIn(context, await seedApplicant());
  await page.goto("/en/setup/business");
  await page.waitForLoadState("networkidle");
  await page.getByRole("link", { name: MESSAGES.en.skip }).click();
  await expect(page).toHaveURL((url) => url.pathname === "/en");
  await page.goto("/en/setup/business");
  await page.getByRole("link", { name: MESSAGES.en.back }).click();
  await expect(page).toHaveURL((url) => url.pathname === "/en");
});

test("a store under review sees Get started with its business step done", async ({
  page,
  context,
}) => {
  const t = MESSAGES.en;
  await signedIn(
    context,
    await seedVendorPerson({ storeName: "Lavoie Market", status: "under_review" }),
  );
  await page.goto("/en");
  await expect(
    page.getByRole("heading", {
      level: 1,
      name: fill(t.homeWelcomeName, { name: "Lavoie Market" }),
    }),
  ).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(fill(t.progressDone, { done: "1", total: "4" }))).toBeVisible();
  await expect(page.getByText(t.app_review, { exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: t.offer_store })).toBeVisible();
  // The account pill: the store and that it is not open yet (display only).
  await expect(page.getByText(t.pillNotOpen).first()).toBeVisible();
  await expectAccessible(page);
  await expectNoBlue(page);
});

test("an approved store sees its orders home, without Get started", async ({ page, context }) => {
  const t = MESSAGES.en;
  await signedIn(context, await seedVendorPerson({ storeName: "Open Market" }));
  await page.goto("/en");
  await expect(page.getByRole("heading", { level: 1, name: "Open Market" })).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.getByText(t.getStartedTitle)).toHaveCount(0);
  await expect(page.getByText(t.pillOpen).first()).toBeVisible();
  await expectAccessible(page);
  await expectNoBlue(page);
});

// The answer to "What do you do?" decides the portal (src/lib/setup.ts portalOf), read back from
// the store's category: one run for a food vendor, one for an appointment vendor.
test("a restaurant gets Your menu and no bookings note", async ({ page, context }) => {
  const t = MESSAGES.en;
  await signedIn(
    context,
    await seedVendorPerson({
      storeName: "Pho Corner",
      status: "under_review",
      category: "restaurant",
    }),
  );
  await page.goto("/en");
  await expect(page.getByRole("heading", { name: t.offer_food })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(t.offer_food_body)).toBeVisible();
  await expect(page.getByText(fill(t.progressDone, { done: "1", total: "4" }))).toBeVisible();
  await expect(page.getByText(t.bookingsSoonTitle)).toHaveCount(0);
  await expectAccessible(page);
  await expectNoBlue(page);
});

test("a health and wellness clinic gets its services, its licence and Bookings open soon", async ({
  page,
  context,
}) => {
  const t = MESSAGES.fr;
  await signedIn(
    context,
    await seedVendorPerson({
      storeName: "Clinique Lavoie",
      status: "under_review",
      kind: "service",
      category: "wellness",
    }),
  );
  await page.goto("/fr");
  await expect(page.getByRole("heading", { name: t.offer_appointments })).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.getByRole("heading", { name: t.step_licence })).toBeVisible();
  await expect(page.getByText(fill(t.progressDone, { done: "1", total: "5" }))).toBeVisible();
  await expect(page.getByRole("note")).toContainText(t.bookingsSoonTitle);
  await expectAccessible(page);
  await expectNoBlue(page);
});
