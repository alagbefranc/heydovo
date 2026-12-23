import { test } from "@playwright/test";

import { MESSAGES } from "../src/lib/i18n";

/**
 * Design review screenshots of the sign-in states that need no backend, in both languages and at
 * both widths. Runs only with E2E_SHOTS_DIR set, which names a folder outside the repository;
 * screenshots are never committed. The states that need Supabase Auth are in e2e-real/shots.spec.ts.
 */
const dir = process.env["E2E_SHOTS_DIR"];
test.skip(dir === undefined, "E2E_SHOTS_DIR is not set");

for (const lang of ["en", "fr"] as const) {
  test(`sign-in states (${lang})`, async ({ page }, info) => {
    const t = MESSAGES[lang];
    const shot = async (name: string) => {
      // Settled states only: no entrance or message animation half-way.
      await page.waitForFunction(() =>
        document.getAnimations().every((a) => a.playState !== "running"),
      );
      await page.screenshot({ path: `${dir ?? ""}/${name}-${lang}-${info.project.name}.png` });
    };
    await page.goto(`/${lang}/sign-in`);
    await shot("a1-email");
    await page.getByRole("button", { name: t.continueButton }).click();
    await shot("a2-email-empty");
    await page.getByLabel(t.emailLabel).fill("owner-at-corner");
    await page.getByRole("button", { name: t.continueButton }).click();
    await shot("a3-email-malformed");
    await page.getByLabel(t.emailLabel).fill("owner@corner-market.example");
    await page.getByRole("button", { name: t.continueButton }).click();
    await shot("b1-password");
    await page.getByRole("button", { name: t.signInButton }).click();
    await shot("b2-password-empty");
    await page.goto(`/${lang}/sign-up`);
    await shot("c1-sign-up");
    await page.getByLabel(t.emailLabel).fill("owner@corner-market.example");
    await page.getByRole("button", { name: t.continueButton }).click();
    await shot("c2-sign-up-password");
    for (const r of ["idle", "ended", "out", "out-local", "codes"]) {
      await page.goto(`/${lang}/sign-in?r=${r}`);
      await shot(`n-${r}`);
    }
  });
}
