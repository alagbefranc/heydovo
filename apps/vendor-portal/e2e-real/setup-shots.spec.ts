import { type Page, expect, test } from "@playwright/test";

import { MESSAGES } from "../src/lib/i18n";
import { seedApplicant, seedVendorPerson } from "./db";
import { asOwnClient, signedIn } from "./stack";

/**
 * Design review screenshots of slice 2 (D-180) on the real stack: Get started, step 1 empty and
 * with its errors, the success screen, Get started after, and a store under review, in both
 * languages and at both widths. Runs only with E2E_SHOTS_DIR set (a folder outside the repo).
 */
const dir = process.env["E2E_SHOTS_DIR"];
test.skip(
  dir === undefined || process.env["E2E_REAL_SKIP"] !== undefined,
  "E2E_SHOTS_DIR is not set",
);

test.beforeEach(async ({ context }, info) => {
  await asOwnClient(context, info.testId);
});

/** Shoot only once the motion has stopped and every photo has decoded. */
const settled = (page: Page) =>
  page.waitForFunction(
    () =>
      document.getAnimations().every((a) => a.playState !== "running") &&
      [...document.images]
        .filter((img) => img.checkVisibility())
        .every((img) => img.complete && img.naturalWidth > 0),
  );

for (const lang of ["en", "fr"] as const) {
  test(`slice 2 screens (${lang})`, async ({ page, context }, info) => {
    const t = MESSAGES[lang];
    // Wizard screens as a person sees them (the viewport); the long Home page in full.
    const shot = async (name: string, fullPage = false) => {
      await settled(page);
      await page.screenshot({
        path: `${dir ?? ""}/${name}-${lang}-${info.project.name}.png`,
        fullPage,
      });
    };
    await signedIn(context, await seedApplicant());
    // Home before applying rests on refusals that hang locally (setup.spec.ts REFUSALS_HANG).
    await page.goto(`/${lang}/setup`);
    await expect(page.getByRole("heading", { level: 1, name: t.startTitle })).toBeVisible();
    await shot("s2-1-start");
    await page.getByRole("link", { name: t.startButton }).click();
    await expect(page.getByRole("heading", { level: 1, name: t.groupLabel })).toBeVisible({
      timeout: 30_000,
    });
    await page.waitForLoadState("networkidle");
    await shot("s2-2a-what");
    await page.getByRole("button", { name: t.next }).click();
    await expect(page.getByRole("main").getByText(t.errGroup, { exact: true })).toBeVisible();
    await shot("s2-3a-what-errors");
    await page.getByRole("button", { name: t.group_grocer }).click();
    await shot("s2-3b-what-chosen");
    await page.getByRole("button", { name: t.next }).click();
    await shot("s2-3c-names");
    await page
      .getByLabel(t.displayNameLabel)
      .fill(lang === "fr" ? "Épicerie Lavoie" : "Corner Market");
    await page.getByLabel(t.legalNameLabel).fill("Corner Market Inc.");
    await shot("s2-4a-what-filled");
    await page.getByRole("button", { name: t.next }).click();
    await expect(page.getByRole("heading", { level: 1, name: t.wizWhereTitle })).toBeVisible();
    await shot("s2-5b-where");
    await page.getByRole("button", { name: t.next }).click();
    await expect(page.getByText(t.errProvince, { exact: true })).toBeVisible();
    await shot("s2-6b-where-errors");
    await page.getByLabel(t.line1Label).fill("1 Main St");
    await page.getByLabel(t.cityLabel).fill("Winnipeg");
    await page.getByRole("combobox", { name: t.provinceLabel }).click();
    await page.getByRole("option", { name: t.prov_MB }).click();
    await page.getByLabel(t.postalCodeLabel).fill("R3C 1A1");
    await shot("s2-7b-where-filled");
    await page.getByRole("button", { name: t.next }).click();
    await expect(page.getByRole("heading", { level: 1, name: t.doneTitle })).toBeVisible({
      timeout: 30_000,
    });
    await shot("s2-8-done");
    await page.getByRole("link", { name: t.doneButton }).click();
    await expect(page.getByRole("heading", { name: t.reviewTitle })).toBeVisible({
      timeout: 30_000,
    });
    await shot("s2-9-home-after", true);
  });

  test(`a store under review (${lang})`, async ({ page, context }, info) => {
    await signedIn(
      context,
      await seedVendorPerson({ storeName: "Lavoie Market", status: "under_review" }),
    );
    await page.goto(`/${lang}`);
    await expect(page.getByRole("heading", { name: MESSAGES[lang].reviewTitle })).toBeVisible({
      timeout: 30_000,
    });
    await settled(page);
    await page.screenshot({
      path: `${dir ?? ""}/s2-7-under-review-${lang}-${info.project.name}.png`,
      fullPage: true,
    });
  });
}

// Each niche's Home (store, food, at the customer's place, appointments with a licence).
const NICHES = [
  { niche: "store", kind: "product", category: "groceries", name: "Lavoie Market" },
  { niche: "food", kind: "product", category: "restaurant", name: "Pho Corner" },
  { niche: "onsite", kind: "service", category: "home_services", name: "Lavoie Plumbing" },
  { niche: "appointments", kind: "service", category: "wellness", name: "Clinique Lavoie" },
] as const;

for (const n of NICHES) {
  test(`${n.niche} home (en)`, async ({ page, context }, info) => {
    await signedIn(
      context,
      await seedVendorPerson({
        storeName: n.name,
        status: "under_review",
        kind: n.kind,
        category: n.category,
      }),
    );
    await page.goto("/en");
    await expect(page.getByRole("heading", { name: MESSAGES.en.reviewTitle })).toBeVisible({
      timeout: 30_000,
    });
    await settled(page);
    await page.screenshot({
      path: `${dir ?? ""}/s2-8-niche-${n.niche}-en-${info.project.name}.png`,
      fullPage: true,
    });
  });
}
