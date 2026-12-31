import { type Page, expect, test } from "@playwright/test";

import { MESSAGES } from "../src/lib/i18n";
import { COOKIES } from "../src/worker/session";

/**
 * A slow phone shows a page seconds before its scripts have come. What is typed meanwhile sits in
 * the box while the form knows nothing of it, and the form used to empty the box as it woke
 * (D-268): the person then read "Enter your email address" under the address they had typed.
 */

const EMAIL = "owner@corner-market.example";

/** Opens a page whose scripts wait; gives back what lets them come, once the form is awake. */
async function asleep(page: Page, path: string): Promise<() => Promise<void>> {
  let come = (): void => undefined;
  const scripts = new Promise<void>((resolve) => {
    come = resolve;
  });
  await page.route("**/_next/static/**/*.js", async (route) => {
    await scripts;
    await route.continue();
  });
  await page.goto(path, { waitUntil: "commit" });
  return async () => {
    come();
    await page.waitForFunction(() =>
      Object.keys(document.querySelector("form") ?? {}).some((key) => key.startsWith("__react")),
    );
    // Whatever the form still does as it wakes has been done.
    await page.evaluate(
      () =>
        new Promise((resolve) => {
          requestAnimationFrame(() => setTimeout(resolve, 300));
        }),
    );
  };
}

for (const lang of ["en", "fr"] as const) {
  const t = MESSAGES[lang];
  for (const path of ["sign-in", "sign-up"] as const) {
    test(`${path}: an email typed before the page was ready stays (${lang})`, async ({ page }) => {
      const wake = await asleep(page, `/${lang}/${path}`);
      const email = page.getByLabel(t.emailLabel);
      await email.click();
      await page.keyboard.type(EMAIL);
      await wake();
      await expect(email).toHaveValue(EMAIL);
      await expect(email).toBeFocused();
      await page.getByRole("button", { name: t.continueButton }).click();
      await expect(page.getByLabel(t.passwordLabel, { exact: true })).toBeFocused();
      await expect(page.getByText(EMAIL)).toBeVisible();
    });

    test(`${path}: Continue pressed before the page was ready loses nothing (${lang})`, async ({
      page,
    }) => {
      const wake = await asleep(page, `/${lang}/${path}`);
      await page.getByLabel(t.emailLabel).fill(EMAIL);
      const go = page.getByRole("button", { name: t.continueButton });
      // The browser would send the form itself and load the page again: the CSP forbids it.
      await go.click({ noWaitAfter: true });
      await wake();
      await expect(page.getByLabel(t.emailLabel)).toHaveValue(EMAIL);
      await go.click();
      await expect(page.getByLabel(t.passwordLabel, { exact: true })).toBeFocused();
    });

    test(`${path}: typing goes on as the page gets ready (${lang})`, async ({ page }) => {
      const wake = await asleep(page, `/${lang}/${path}`);
      const email = page.getByLabel(t.emailLabel);
      await email.click();
      await page.keyboard.type(EMAIL.slice(0, 9));
      await wake();
      await page.keyboard.type(EMAIL.slice(9));
      await expect(email).toHaveValue(EMAIL);
    });
  }

  /** The code step, as the password step leaves it; gives back each code sent. */
  async function codeStep(page: Page): Promise<unknown[]> {
    await page.context().addCookies([
      {
        ...{ name: COOKIES.pending, value: "made-up", domain: "localhost", path: "/" },
        ...{ httpOnly: true, secure: true, sameSite: "Strict" as const },
      },
    ]);
    const sent: unknown[] = [];
    await page.route("**/auth/verify", (route) => {
      sent.push((route.request().postDataJSON() as { code?: unknown }).code);
      return route.fulfill({ status: 429, json: { error: { code: "RATE_LIMITED" } } });
    });
    return sent;
  }

  test(`the code: digits typed before the page was ready show and count (${lang})`, async ({
    page,
  }) => {
    const sent = await codeStep(page);
    const wake = await asleep(page, `/${lang}/sign-in/2fa`);
    await page.getByLabel(t.codeLabel).click();
    await page.keyboard.type("1a2 3");
    await wake();
    await expect(page.locator(".vp-otp__cell")).toHaveText(["1", "2", "3", "", "", ""]);
    await page.keyboard.type("456");
    await expect.poll(() => sent).toEqual(["123456"]);
  });

  test(`the code: a whole one typed before the page was ready is sent, once (${lang})`, async ({
    page,
  }) => {
    const sent = await codeStep(page);
    const wake = await asleep(page, `/${lang}/sign-in/2fa`);
    await page.getByLabel(t.codeLabel).click();
    await page.keyboard.type("123456");
    await wake();
    // The answer empties the boxes for another try, as after any refused code.
    await expect(page.locator(".vp-otp__cell")).toHaveText(["", "", "", "", "", ""]);
    expect(sent).toEqual(["123456"]);
  });

  // Or a page loaded again would send an old code by itself, and use up a try.
  test(`the code: the browser puts none back on a reload (${lang})`, async ({ page }) => {
    const sent = await codeStep(page);
    await asleep(page, `/${lang}/sign-in/2fa`);
    await page.getByLabel(t.codeLabel).click();
    await page.keyboard.type("123456");
    await page.reload({ waitUntil: "commit" });
    await expect(page.getByLabel(t.codeLabel)).toHaveValue("");
    expect(sent).toEqual([]);
  });
}
