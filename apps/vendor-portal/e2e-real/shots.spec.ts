import { expect, test } from "@playwright/test";

import { MESSAGES } from "../src/lib/i18n";
import { seedVendorPerson } from "./db";
import { asOwnClient, totp } from "./stack";

/**
 * Design review screenshots of the three slice 1 screens (sign-in, code, landing) on the real
 * stack, in both languages and at both widths. Runs only with E2E_SHOTS_DIR set, which names a
 * folder outside the repository; screenshots are never committed.
 */
const dir = process.env["E2E_SHOTS_DIR"];
test.skip(
  dir === undefined || process.env["E2E_REAL_SKIP"] !== undefined,
  "E2E_SHOTS_DIR is not set",
);

test.beforeEach(async ({ context }, info) => {
  await asOwnClient(context, info.testId);
});

for (const lang of ["en", "fr"] as const) {
  test(`screens (${lang})`, async ({ page }, info) => {
    const t = MESSAGES[lang];
    const shot = (name: string) =>
      page.screenshot({
        path: `${dir ?? ""}/${name}-${lang}-${info.project.name}.png`,
        fullPage: true,
      });
    const person = await seedVendorPerson({
      storeName: lang === "fr" ? "Épicerie Lavoie" : "Corner Market",
    });
    await page.goto(`/${lang}/sign-in`);
    await page.waitForLoadState("networkidle");
    await shot("1-sign-in");
    await page.getByLabel(t.emailLabel).fill(person.email);
    await page.getByLabel(t.passwordLabel).fill(person.password);
    await page.getByRole("button", { name: t.signInButton }).click();
    await expect(page).toHaveURL((url) => url.pathname + url.search === `/${lang}/sign-in/2fa`, {
      timeout: 30_000,
    });
    await page.waitForLoadState("networkidle");
    await shot("2-code");
    await page.getByLabel(t.codeLabel).fill(totp(person.secret ?? ""));
    await expect(page.getByText(t.welcomeTitle)).toBeVisible({ timeout: 30_000 });
    await page.waitForTimeout(400);
    await shot("3-landing");
  });
}
