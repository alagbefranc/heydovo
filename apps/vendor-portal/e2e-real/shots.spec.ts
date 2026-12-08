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
    const shot = async (name: string) => {
      await page.waitForFunction(() =>
        document.getAnimations().every((a) => a.playState !== "running"),
      );
      await page.screenshot({
        path: `${dir ?? ""}/${name}-${lang}-${info.project.name}.png`,
        fullPage: true,
      });
    };
    const person = await seedVendorPerson({
      storeName: lang === "fr" ? "Épicerie Lavoie" : "Corner Market",
    });
    await page.goto(`/${lang}/sign-in`);
    await page.waitForLoadState("networkidle");
    await shot("1-sign-in");
    await page.getByLabel(t.emailLabel).fill(person.email);
    await page.getByRole("button", { name: t.continueButton }).click();
    await page.getByLabel(t.passwordLabel).fill("wrong-password-123");
    await page.getByRole("button", { name: t.signInButton }).click();
    await expect(page.getByRole("main").getByText(t.errCredentials)).toBeVisible({
      timeout: 30_000,
    });
    await shot("1c-password-wrong");
    await page.getByLabel(t.passwordLabel).fill(person.password);
    await page.getByRole("button", { name: t.signInButton }).click();
    await expect(page).toHaveURL((url) => url.pathname + url.search === `/${lang}/sign-in/2fa`, {
      timeout: 30_000,
    });
    await page.waitForLoadState("networkidle");
    await shot("2-code");
    await page.keyboard.type("12");
    await shot("2b-code-typing");
    await page.keyboard.press("Backspace");
    await page.keyboard.press("Backspace");
    const wrong = totp(person.secret ?? "") === "000000" ? "111111" : "000000";
    await page.getByLabel(t.codeLabel).fill(wrong);
    await expect(page.getByRole("main").getByText(t.errCode)).toBeVisible({ timeout: 30_000 });
    await shot("2c-code-wrong");
    await page.getByLabel(t.codeLabel).fill(totp(person.secret ?? ""));
    await expect(page.getByText(t.welcomeTitle)).toBeVisible({ timeout: 30_000 });
    await page.waitForTimeout(400);
    await shot("3-landing");
  });
}
