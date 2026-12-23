import { type Page, expect, test } from "@playwright/test";

import {
  expectAccessible,
  expectErrorUnder,
  expectNoBlue,
  expectNoCspViolations,
  watchCsp,
  stepOf,
} from "../e2e/helpers";
import { MESSAGES, fill } from "../src/lib/i18n";
import { groupPhoto } from "../src/lib/photos";
import { portalOf } from "../src/lib/setup";
import { wizardProgress } from "../src/lib/steps";
import { seedApplicant, seedVendorPerson, sql } from "./db";
import { expectScreenFits } from "./fits";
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
  await expect(page.getByRole("heading", { name: t.reviewTitle_none })).toBeVisible();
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
    const bar = (screen: number) =>
      page.getByRole("progressbar", {
        name: fill(t.wizProgress, {
          n: String(screen + 1),
          total: String(wizardProgress(run.group, "business", screen).total),
        }),
      });
    const peopleFetched = () =>
      page.evaluate(() =>
        performance.getEntriesByType("resource").some((e) => e.name.includes("/photos/people/")),
      );
    let applies = 0;
    page.on("request", (r) => {
      if (r.url().endsWith("/api/vendor-service/apply")) applies += 1;
    });

    // The opening page: the job in three numbered parts, then the lime button into step 1.
    await page.goto(`/${run.lang}/setup`);
    await expect(page.getByRole("heading", { level: 1, name: t.startTitle })).toBeVisible();
    for (const n of [1, 2, 3] as const) {
      await expect(page.getByRole("heading", { level: 2, name: t[`part_${n}`] })).toBeVisible();
    }
    await page.waitForLoadState("networkidle");
    await expectAccessible(page);
    await expectNoBlue(page);
    await page.getByRole("link", { name: t.startButton }).click();

    // What do you do: eight photo tiles, one question, everything on one screen.
    await expect(page.getByRole("heading", { level: 1, name: t.groupLabel })).toBeVisible({
      timeout: 30_000,
    });
    await expect(page.locator("#main button")).toHaveCount(8);
    await expect(
      page.getByRole("progressbar", { name: fill(t.wizProgress, { n: "1", total: "7" }) }),
    ).toBeVisible();
    await page.waitForLoadState("networkidle");
    await expectScreenFits(page);

    // Next with nothing chosen says so, in the line above the tiles, and moves nothing.
    const top = async () => (await page.locator("#vp-f-group").boundingBox())?.y;
    const before = await top();
    await page.getByRole("button", { name: t.next }).click();
    await expect(page.getByRole("main").getByText(t.errGroup, { exact: true })).toBeVisible();
    expect(await top()).toBe(before);
    await expect(page.locator("#vp-f-group")).toBeFocused();
    await expectAccessible(page);
    await expectNoBlue(page);
    const tile = page.getByRole("button", { name: t[`group_${run.group}`] });
    await tile.click();
    await expect(tile).toHaveAttribute("aria-pressed", "true");
    await page.getByRole("button", { name: t.next }).click();

    // The names: the people of that trade beside them on a wide screen, none on the phone (nor
    // fetched there: a cheap Android on 4G).
    await expect(page.getByRole("heading", { level: 1, name: t.wizTitle })).toBeVisible();
    await expect(bar(1)).toBeVisible();
    const photo = groupPhoto(run.group);
    await expect(page.getByRole("img", { name: t[photo.alt] })).toHaveCount(isPhone(page) ? 0 : 1);
    await page.reload();
    await expect(page.getByRole("heading", { level: 1, name: t.groupLabel })).toBeVisible();
    await page.getByRole("button", { name: t[`group_${run.group}`] }).click();
    await page.getByRole("button", { name: t.next }).click();
    await expect(page.getByRole("heading", { level: 1, name: t.wizTitle })).toBeVisible();
    await page.waitForLoadState("networkidle");
    expect(await peopleFetched()).toBe(!isPhone(page));
    await page.getByRole("button", { name: t.next }).click();
    await expectErrorUnder(
      page.getByLabel(t.displayNameLabel),
      page.getByText(t.errRequired).first(),
    );
    // It asks only its own fields; the address is the next screen.
    await expect(page.getByText(t.errProvince, { exact: true })).toHaveCount(0);
    await expectAccessible(page);
    await expectNoBlue(page);
    await page.getByLabel(t.displayNameLabel).fill("Lavoie");
    await page.getByLabel(t.legalNameLabel).fill("Lavoie Inc.");
    await expectScreenFits(page);
    await page.getByRole("button", { name: t.next }).click();

    // Where you are: Back keeps the names; nothing is sent until this screen's Next.
    await expect(page.getByRole("heading", { level: 1, name: t.wizWhereTitle })).toBeVisible();
    await expect(bar(2)).toBeVisible();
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
    const cards = String(portalOf(run.group).cards.length);
    await expect(page.getByText(fill(t.progressDone, { done: "1", total: cards }))).toBeVisible({
      timeout: 30_000,
    });
    // Astryx's Stepper says which step is done and which is next, not only by its look.
    await expect(stepOf(page, t.step_business)).toContainText(
      run.lang === "en" ? "completed" : "terminé",
    );
    await expect(page.getByRole("heading", { name: t.reviewTitle })).toBeVisible();
    await expect(stepOf(page, t[run.offer])).toBeVisible();
    await expect(page.getByRole("note")).toHaveCount(run.soon ? 1 : 0);
    // One next step, the first open card (a salon's optional licence, D-196; else "Where and when").
    await expect(page.locator(".vp-step.is-next")).toHaveCount(1);
    await expect(page.locator(".vp-step.is-next")).toHaveAttribute("aria-current", "step");
    await expect(page.getByRole("link", { name: t.cta_where })).toBeVisible();
    if (isPhone(page)) {
      const bar = page.getByRole("navigation", { name: t.navMenu });
      await expect(bar.getByRole("link", { name: t.navHome })).toBeVisible();
      await expect(bar.getByRole("button", { name: t.navMore })).toBeVisible();
    } else {
      const side = page.getByRole("navigation", { name: t.navLabel });
      await expect(side.getByRole("link", { name: t.navHome })).toBeVisible();
    }
    await expectAccessible(page);
    await expectNoBlue(page);
    await expectNoCspViolations(page, csp);
  });
}

test("Save and exit keeps step 1's answers on this device until sign-out; nothing is sent", async ({
  page,
  context,
}) => {
  const t = MESSAGES.en;
  await signedIn(context, await seedApplicant());
  const sent: string[] = [];
  page.on("request", (r) => {
    if (r.url().endsWith("/api/vendor-service/apply")) sent.push(r.url());
  });
  await page.goto("/en/setup/business");
  await page.waitForLoadState("networkidle");
  await page.getByRole("button", { name: t.group_beauty }).click();
  await page.getByRole("button", { name: t.next }).click();
  await page.getByLabel(t.displayNameLabel).fill("Studio Lavoie");
  await page.getByRole("textbox", { name: t.businessNumberLabel }).fill("123456789");
  await page.getByRole("button", { name: t.saveExit }).click();
  await expect(page).toHaveURL((url) => url.pathname === "/en");

  // Back in step 1 the answers are there, all but the business number.
  await page.goto("/en/setup/business");
  await expect(page.getByRole("button", { name: t.group_beauty })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await page.getByRole("button", { name: t.next }).click();
  await expect(page.getByLabel(t.displayNameLabel)).toHaveValue("Studio Lavoie");
  await expect(page.getByRole("textbox", { name: t.businessNumberLabel })).toHaveValue("");

  // Signing out leaves nothing of it for the browser's next person.
  await page.getByRole("button", { name: t.signOut, exact: true }).click();
  await expect(page).toHaveURL(/\/en\/sign-in\?r=out/, { timeout: 30_000 });
  expect(await page.evaluate(() => localStorage.getItem("vp-draft-business"))).toBeNull();
  expect(sent).toEqual([]);
});

test("Back from the first question goes to the opening page, and Exit from there home", async ({
  page,
  context,
}) => {
  await signedIn(context, await seedApplicant());
  await page.goto("/en/setup/business");
  await page.getByRole("link", { name: MESSAGES.en.back }).click();
  await expect(page).toHaveURL((url) => url.pathname === "/en/setup");
  await page.getByRole("link", { name: MESSAGES.en.close, exact: true }).click();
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
  await expect(page.getByRole("heading", { name: t.reviewTitle })).toBeVisible();
  await expect(stepOf(page, t.offer_store)).toBeVisible();
  // The store in the menu (the page's top on a phone), and that it is not open yet.
  await expect(page.getByText(t.pillNotOpen).filter({ visible: true })).toHaveCount(1);
  await expectAccessible(page);
  await expectNoBlue(page);
});

test("an approved store sees its open Home, without the checklist", async ({ page, context }) => {
  const t = MESSAGES.en;
  await signedIn(context, await seedVendorPerson({ storeName: "Open Market" }));
  await page.goto("/en");
  await expect(page.getByRole("heading", { level: 1, name: t.home_none })).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.locator(".vp-step")).toHaveCount(0);
  // No opening hours: approved, and closed to customers all the same.
  await expect(page.getByText(t.pillClosed).filter({ visible: true })).toHaveCount(1);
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
  await expect(stepOf(page, t.offer_food)).toBeVisible({ timeout: 30_000 });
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
  await expect(stepOf(page, t.offer_appointments)).toBeVisible({
    timeout: 30_000,
  });
  await expect(stepOf(page, t.step_licence)).toBeVisible();
  await expect(page.getByText(fill(t.progressDone, { done: "1", total: "5" }))).toBeVisible();
  await expect(page.getByRole("note")).toContainText(t.bookingsSoonTitle);
  await expectAccessible(page);
  await expectNoBlue(page);
});
