import { type Page, expect, test } from "@playwright/test";

import { MESSAGES } from "../src/lib/i18n";
import {
  expectAccessible,
  expectErrorUnder,
  expectNoBlue,
  expectNoCspViolations,
  watchCsp,
} from "./helpers";

/**
 * The sign-in steps on the real Worker build, without a backend (the owner's choice of
 * 2026-12-08): (a) the email, (b) the password, (c) the code on its own page. Steps (a) and (b)
 * are one page and one form: nothing leaves the browser until (b) is sent, so step (a) cannot
 * tell anyone whether an account exists. Outcomes that need Supabase Auth (a wrong password or
 * code, the five-code end, no authenticator, the rate limit) run in e2e-real/auth.spec.ts.
 */

/** Every request this page makes to the Worker's own auth routes. */
function authCalls(page: Page): string[] {
  const calls: string[] = [];
  page.on("request", (r) => {
    if (new URL(r.url()).pathname.startsWith("/auth/")) calls.push(r.url());
  });
  return calls;
}

for (const lang of ["en", "fr"] as const) {
  const t = MESSAGES[lang];

  test(`step (a) asks only for the email (${lang})`, async ({ page }) => {
    const csp = await watchCsp(page);
    await page.goto(`/${lang}/sign-in`);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.signInTitle);
    await expect(page.getByLabel(t.emailLabel)).toBeVisible();
    await expect(page.getByLabel(t.passwordLabel)).toHaveCount(0);
    await expect(page.getByRole("button", { name: t.continueButton })).toBeVisible();
    await expectAccessible(page);
    await expectNoBlue(page);
    await expectNoCspViolations(page, csp);
  });

  test(`step (b) shows the email with Change, then the password (${lang})`, async ({ page }) => {
    const csp = await watchCsp(page);
    const calls = authCalls(page);
    await page.goto(`/${lang}/sign-in`);
    await page.getByLabel(t.emailLabel).fill("owner@corner.example");
    await page.getByRole("button", { name: t.continueButton }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.passwordTitle);
    await expect(page.getByText("owner@corner.example", { exact: true })).toBeVisible();
    const password = page.getByLabel(t.passwordLabel);
    await expect(password).toHaveAttribute("type", "password");
    await expect(password).toBeFocused();
    await expect(page.getByRole("button", { name: t.signInButton })).toBeVisible();
    // The email never travels in the address.
    expect(page.url()).not.toContain("corner");
    // Nothing on the page may hold the password as an attribute (native input, not controlled).
    await password.fill("not-a-real-password");
    expect(await page.locator("[value='not-a-real-password']").count()).toBe(0);
    expect(calls).toEqual([]);
    await expectAccessible(page);
    await expectNoBlue(page);
    // "Change" is an action, never underlined, hovered or not (D-178).
    const change = page.getByRole("button", { name: t.changeEmail });
    await expect(change).toHaveCSS("text-decoration-line", "none");
    await change.hover();
    await expect(change).toHaveCSS("text-decoration-line", "none");
    // "Change" goes back to (a) with the email kept.
    await change.click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.signInTitle);
    await expect(page.getByLabel(t.emailLabel)).toHaveValue("owner@corner.example");
    await expect(page.getByLabel(t.emailLabel)).toBeFocused();
    expect(calls).toEqual([]);
    await expectNoCspViolations(page, csp);
  });
}

test("step (a) answers the same whether or not the email has an account (no enumeration)", async ({
  page,
}) => {
  const t = MESSAGES.en;
  const calls = authCalls(page);
  const others: string[] = [];
  page.on("request", (r) => {
    if (r.method() !== "GET") others.push(`${r.method()} ${r.url()}`);
  });
  const stepB = async (email: string): Promise<string> => {
    await page.goto("/en/sign-in");
    await page.getByLabel(t.emailLabel).fill(email);
    await page.getByRole("button", { name: t.continueButton }).click();
    await expect(page.getByLabel(t.passwordLabel)).toBeFocused();
    const html = await page.locator("main").innerHTML();
    // Astryx's generated ids differ between renders; the email is the one expected difference.
    return html.replaceAll(email, "EMAIL").replace(/(id|for|aria-[a-z]+)="[^"]*"/g, '$1=""');
  };
  // A made-up address and one shaped like a real store's: the page cannot know either.
  const unknown = await stepB("nobody-here@example.com");
  const known = await stepB("owner@corner-market.example");
  expect(known).toBe(unknown);
  expect(calls).toEqual([]);
  expect(others).toEqual([]);
});

test("an empty or malformed email is caught under the field, before any call", async ({ page }) => {
  const t = MESSAGES.en;
  const calls = authCalls(page);
  await page.goto("/en/sign-in");
  const email = page.getByLabel(t.emailLabel);
  await page.getByRole("button", { name: t.continueButton }).click();
  await expectErrorUnder(email, page.getByRole("main").getByText(t.errEmail));
  await expect(email).toBeFocused();
  await email.fill("owner-at-corner");
  await email.press("Enter");
  await expectErrorUnder(email, page.getByRole("main").getByText(t.errEmailFormat));
  await expectAccessible(page);
  expect(calls).toEqual([]);
});

test("an empty password is caught under the field, before any call", async ({ page }) => {
  const t = MESSAGES.fr;
  const calls = authCalls(page);
  await page.goto("/fr/sign-in");
  await page.getByLabel(t.emailLabel).fill("owner@corner.example");
  await page.getByRole("button", { name: t.continueButton }).click();
  await page.getByRole("button", { name: t.signInButton }).click();
  await expectErrorUnder(
    page.getByLabel(t.passwordLabel),
    page.getByRole("main").getByText(t.errPassword),
  );
  await expectAccessible(page);
  await expectNoBlue(page);
  expect(calls).toEqual([]);
});

for (const lang of ["en", "fr"] as const) {
  const t = MESSAGES[lang];

  test(`five wrong codes end in a locked-out panel that says what to do (${lang})`, async ({
    page,
  }) => {
    const csp = await watchCsp(page);
    await page.goto(`/${lang}/sign-in?r=codes`);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.lockedTitle);
    await expect(page.getByText(t.noticeCodes)).toBeVisible();
    await expect(page.getByLabel(t.emailLabel)).toHaveCount(0);
    await expectAccessible(page);
    await expectNoBlue(page);
    await page.getByRole("button", { name: t.signInAgain }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.signInTitle);
    await expect(page.getByLabel(t.emailLabel)).toBeFocused();
    await expect(page.getByText(t.noticeCodes)).toHaveCount(0);
    await expectNoCspViolations(page, csp);
  });

  test(`idle, ended and out-local notices show above the email (${lang})`, async ({ page }) => {
    for (const [r, key] of [
      ["idle", "noticeIdle"],
      ["ended", "noticeEnded"],
      ["out-local", "noticeOutLocal"],
    ] as const) {
      await page.goto(`/${lang}/sign-in?r=${r}`);
      const notice = page.getByText(t[key]);
      await expect(notice).toBeVisible();
      const [n, f] = [
        await notice.boundingBox(),
        await page.getByLabel(t.emailLabel).boundingBox(),
      ];
      expect(n && f && n.y < f.y).toBe(true);
      await expectAccessible(page);
      await expectNoBlue(page);
    }
  });
}

test("one centred column under a slim ink bar, and nothing else on the page", async ({ page }) => {
  await page.goto("/en/sign-in");
  const bar = page.locator("header");
  await expect(bar).toBeVisible();
  const ink = await page.evaluate(() =>
    getComputedStyle(document.documentElement).getPropertyValue("--color-ink").trim(),
  );
  expect(ink).not.toBe("");
  const [barBg, inkRgb] = await bar.evaluate((el, value) => {
    const probe = document.createElement("i");
    probe.style.color = value;
    document.body.append(probe);
    const rgb = getComputedStyle(probe).color;
    probe.remove();
    return [getComputedStyle(el).backgroundColor, rgb];
  }, ink);
  expect(barBg).toBe(inkRgb);
  const barBox = await bar.boundingBox();
  expect(barBox && barBox.height <= 72).toBe(true);
  // No picture, no side panel: the question, the field, the button.
  await expect(page.locator("main img")).toHaveCount(0);
  await expect(page.locator("aside")).toHaveCount(0);
  const width = page.viewportSize()?.width ?? 0;
  const form = await page.locator("form").boundingBox();
  expect(form).not.toBeNull();
  if (form === null) return;
  expect(form.width).toBeLessThanOrEqual(420);
  // Centred, within a pixel or two.
  expect(Math.abs(form.x + form.width / 2 - width / 2)).toBeLessThanOrEqual(2);
  // The button sits directly under the field, full width.
  const field = await page.getByLabel(MESSAGES.en.emailLabel).boundingBox();
  const button = await page.getByRole("button", { name: MESSAGES.en.continueButton }).boundingBox();
  expect(field && button && Math.abs(button.width - form.width) <= 1).toBe(true);
  expect(field && button && button.y - (field.y + field.height) <= 32).toBe(true);
  // Sentence case, normal tracking (CRAFT_RULES T8): "Continue", not "CONTINUE".
  const label = page.getByRole("button", { name: MESSAGES.en.continueButton });
  await expect(label).toHaveCSS("text-transform", "none");
  await expect(label).toHaveCSS("letter-spacing", "normal");
});
