import { type BrowserContext, type Page, expect, test } from "@playwright/test";

import { expectAccessible, expectNoBlue, expectNoCspViolations, watchCsp } from "../e2e/helpers";
import { MESSAGES } from "../src/lib/i18n";
import { seedApplicant, seedVendorPerson } from "./db";
import { asOwnClient, signedIn } from "./stack";

/**
 * D-206 on the real stack: what the owner met on staging on 2026-12-10, signed in with no store.
 * (1) a sign-in with no application never gets a step that needs one; (3) every signed-in screen
 * has sign-out one tap from a control in view, and it ends the session. (2), the words after
 * repeated failures of `apply`, has no real case here: nothing in this stack answers UNAVAILABLE
 * to a well-formed apply on purpose, so it is held by test/i18n.test.ts and test/client.test.ts.
 * With E2E_SHOTS_DIR set (a folder outside the repo) the changed screens are photographed.
 */

test.skip(process.env["E2E_REAL_SKIP"] !== undefined, process.env["E2E_REAL_SKIP"] ?? "");
test.setTimeout(240_000);

test.beforeEach(async ({ context }, info) => {
  await asOwnClient(context, info.testId);
});

const en = MESSAGES.en;
const dir = process.env["E2E_SHOTS_DIR"];

/** As setup.spec.ts: a refusal thrown across Wrangler's dev registry hangs, then reads UNAVAILABLE. */
const REFUSALS_HANG =
  "a refusal thrown across Wrangler's dev registry hangs and comes back UNAVAILABLE (secure-pages' REFUSALS_HANG)";

async function shot(page: Page, name: string, project: string): Promise<void> {
  if (dir === undefined) return;
  await page.waitForFunction(
    () =>
      document.getAnimations().every((a) => a.playState !== "running") &&
      [...document.images]
        .filter((img) => img.checkVisibility())
        .every((img) => img.complete && img.naturalWidth > 0),
  );
  await page.screenshot({ path: `${dir}/${name}-${project}.png` });
}

const sessionCookies = async (context: BrowserContext): Promise<string[]> =>
  (await context.cookies()).map((c) => c.name).filter((n) => n.startsWith("__Host-vp-"));

/** The one control in view that signs out, in the viewport without scrolling. */
async function expectSignOutInView(page: Page): Promise<void> {
  const out = page.getByRole("button", { name: en.signOut, exact: true }).filter({ visible: true });
  await expect(out).toHaveCount(1);
  await expect(out).toBeInViewport();
  // A finger-sized target (WCAG 2.2 target size, and the portal's 36 px chips).
  const box = await out.boundingBox();
  expect(box?.height ?? 0).toBeGreaterThanOrEqual(36);
}

async function signOutHere(page: Page, context: BrowserContext): Promise<void> {
  await page
    .getByRole("button", { name: en.signOut, exact: true })
    .filter({ visible: true })
    .click();
  await expect(page).toHaveURL(/\/en\/sign-in\?r=out$/, { timeout: 30_000 });
  await expect(page.getByText(en.noticeOut)).toBeVisible();
  expect(await sessionCookies(context)).toEqual([]);
}

const STEPS = [
  { path: "where", title: en.waysTitle_work },
  { path: "catalogue", title: en.offer_onsite_cta },
  { path: "payouts", title: en.payoutsTitle },
  { path: "licence", title: en.licenceTitle },
] as const;

test("a sign-in with no application never gets a step that needs one, by its address", async ({
  page,
  context,
}, info) => {
  await signedIn(context, await seedApplicant());
  for (const step of [
    { path: "where", form: page.getByRole("switch").first() },
    { path: "catalogue", form: page.getByLabel(en.priceLabel) },
    { path: "payouts", form: page.getByRole("button", { name: en.payoutsButton }) },
    { path: "licence", form: page.getByRole("button", { name: en.sendFile }) },
  ]) {
    await page.goto(`/en/setup/${step.path}`);
    // Sent to step 1; here, where the two refusals behind "has not applied" hang (REFUSALS_HANG),
    // the page cannot tell and says it could not reach the store. Never the step's form.
    const stepOne = page.getByRole("heading", { level: 1, name: en.groupLabel });
    const unreachable = page.getByRole("heading", { level: 1, name: en.loadFailedTitle });
    await expect(stepOne.or(unreachable)).toBeVisible({ timeout: 90_000 });
    await expect(step.form).toHaveCount(0);
    await expectSignOutInView(page);
    if (step.path === "where") await shot(page, "no-store-step2", info.project.name);
  }
  await signOutHere(page, context);
});

test.fixme(`a sign-in with no application is sent from a later step to step 1 (${REFUSALS_HANG})`, async ({
  page,
  context,
}) => {
  await signedIn(context, await seedApplicant());
  for (const step of STEPS) {
    await page.goto(`/en/setup/${step.path}`);
    await expect(page).toHaveURL(/\/en\/setup\/business$/, { timeout: 30_000 });
    await expect(page.getByRole("heading", { level: 1, name: en.groupLabel })).toBeVisible();
  }
});

test.fixme(`Get started offers a sign-in with no application step 1 only (${REFUSALS_HANG})`, async ({
  page,
  context,
}) => {
  await signedIn(context, await seedApplicant());
  await page.goto("/en");
  await expect(page.getByRole("heading", { level: 1, name: en.homeWelcome })).toBeVisible({
    timeout: 30_000,
  });
  const links = await page
    .locator("#main a[href*='/setup/']")
    .evaluateAll((all) => all.map((a) => new URL((a as HTMLAnchorElement).href).pathname));
  expect(links).toEqual(["/en/setup"]);
  await expect(page.getByText(en.lockedCard)).toHaveCount(3);
});

test("step 1 has sign-out in view for a sign-in with no store, and it ends the session", async ({
  page,
  context,
}, info) => {
  const csp = await watchCsp(page);
  await signedIn(context, await seedApplicant());
  await page.goto("/en/setup/business");
  await expect(page.getByRole("heading", { level: 1, name: en.groupLabel })).toBeVisible({
    timeout: 30_000,
  });
  await page.waitForLoadState("networkidle");
  await expectSignOutInView(page);
  // Nothing wider than the screen with the new control in the bar.
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
    page.viewportSize()?.width ?? 0,
  );
  await expectAccessible(page);
  await expectNoBlue(page);
  await expectNoCspViolations(page, csp);
  await shot(page, "step1-sign-out", info.project.name);
  await signOutHere(page, context);
});

test("home has sign-out in view before the store is read, and when it cannot be", async ({
  page,
  context,
}, info) => {
  await signedIn(context, await seedApplicant());
  await page.goto("/en");
  // While the store loads there is no account pill yet: sign-out is there all the same.
  await expectSignOutInView(page);
  // Get started on staging; here the two refusals hang (REFUSALS_HANG) and home says so.
  const welcome = page.getByRole("heading", { level: 1, name: en.homeWelcome });
  const unreachable = page.getByRole("heading", { level: 1, name: en.loadFailedTitle });
  await expect(welcome.or(unreachable)).toBeVisible({ timeout: 90_000 });
  if (await unreachable.isVisible()) {
    await expectSignOutInView(page);
    await shot(page, "home-unreachable", info.project.name);
    await signOutHere(page, context);
  }
});

test("every set-up screen of a store has sign-out in view, the success screen too", async ({
  page,
  context,
}, info) => {
  const csp = await watchCsp(page);
  await signedIn(
    context,
    await seedVendorPerson({
      storeName: "Lavoie Plumbing",
      status: "under_review",
      kind: "service",
      category: "home_services",
    }),
  );
  for (const step of [{ path: "business", title: en.groupLabel }, ...STEPS]) {
    await page.goto(`/en/setup/${step.path}`);
    await expect(page.getByRole("heading", { level: 1, name: step.title })).toBeVisible({
      timeout: 30_000,
    });
    await expectSignOutInView(page);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      page.viewportSize()?.width ?? 0,
    );
  }
  // Step 2 saved through the real gateway, then its success screen.
  await page.goto("/en/setup/where");
  await expect(page.getByRole("heading", { level: 1, name: en.waysTitle_work })).toBeVisible({
    timeout: 30_000,
  });
  await shot(page, "step2-sign-out", info.project.name);
  await page.getByRole("button", { name: en.next }).click();
  await expect(page.getByRole("heading", { level: 1, name: en.hoursTitle_work })).toBeVisible();
  await page.getByRole("button", { name: en.next }).click();
  await expect(page.getByRole("heading", { level: 1, name: en.doneTitle })).toBeVisible({
    timeout: 30_000,
  });
  await expectSignOutInView(page);
  await expectAccessible(page);
  await expectNoBlue(page);
  await expectNoCspViolations(page, csp);
  await shot(page, "done-sign-out", info.project.name);
  await signOutHere(page, context);
});

/**
 * Photographs only (E2E_SHOTS_DIR): step 1 after apply failed twice. The failure here is real but
 * local: this sign-in already has an application, vendor-service refuses the second one, and that
 * refusal hangs across the dev registry and reads UNAVAILABLE (REFUSALS_HANG). Where refusals
 * arrive (staging) the same try is APPLICATION_OPEN and the step is done, so this is no test of
 * the product: the words are held by test/i18n.test.ts.
 */
for (const lang of ["en", "fr"] as const) {
  test(`shots: step 1 after apply failed twice (${lang})`, async ({ page, context }, info) => {
    test.skip(dir === undefined, "E2E_SHOTS_DIR is not set");
    const t = MESSAGES[lang];
    await signedIn(context, await seedVendorPerson({ status: "applied", applicant: true }));
    await page.goto(`/${lang}/setup/business`);
    await page.getByRole("button", { name: t.group_grocer }).click();
    await page.getByRole("button", { name: t.next }).click();
    await page.getByLabel(t.displayNameLabel).fill("Corner Market");
    await page.getByLabel(t.legalNameLabel).fill("Corner Market Inc.");
    await page.getByRole("button", { name: t.next }).click();
    await page.getByLabel(t.line1Label).fill("1 Main St");
    await page.getByLabel(t.cityLabel).fill("Winnipeg");
    await page.getByRole("combobox", { name: t.provinceLabel }).click();
    await page.getByRole("option", { name: t.prov_MB }).click();
    await page.getByLabel(t.postalCodeLabel).fill("R3C 1A1");
    await page.getByRole("button", { name: t.next }).click();
    await expect(page.getByText(t.errApplyUnavailable)).toBeVisible({ timeout: 60_000 });
    await shot(page, `step1-failed-once-${lang}`, info.project.name);
    await page.getByRole("button", { name: t.next }).click();
    await expect(page.getByText(t.errApplyOutage)).toBeVisible({ timeout: 60_000 });
    // Support's address and the reference the Worker logged this try under.
    await expect(page.getByText(/support@heydovo\.com.*[0-9a-f]{8}-[0-9a-f-]{27}/)).toBeVisible();
    await page.getByText(t.errApplyOutage).scrollIntoViewIfNeeded();
    await shot(page, `step1-outage-${lang}`, info.project.name);
  });
}
