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

test("one narrow column, with the photos beside it or, on the phone, one above it", async ({
  page,
}) => {
  await page.goto("/en/sign-in");
  await page.waitForLoadState("networkidle");
  const phone = (page.viewportSize()?.width ?? 0) < 1024;
  const form = await page.locator("form").boundingBox();
  expect(form).not.toBeNull();
  if (form === null) return;
  expect(form.width).toBeLessThanOrEqual(420);
  // Nothing but the question, its field and its button in the column; the people beside it.
  await expect(page.locator("main img")).toHaveCount(0);
  const photos = page.locator("aside img").filter({ visible: true });
  await expect(photos).toHaveCount(phone ? 1 : 2);
  const photo = await photos.first().boundingBox();
  if (phone) expect((photo?.y ?? 0) + (photo?.height ?? 0)).toBeLessThanOrEqual(form.y);
  else expect(photo?.x ?? 0).toBeGreaterThanOrEqual(form.x + form.width);
  // The photos lean, but never widen the page, and the first step needs no scrolling.
  const over = await page.evaluate(() => [
    document.documentElement.scrollWidth - window.innerWidth,
    document.documentElement.scrollHeight - window.innerHeight,
  ]);
  expect(over[0]).toBeLessThanOrEqual(0);
  expect(over[1]).toBeLessThanOrEqual(0);
  // Every photo says what it shows.
  for (const img of await page.locator("aside img").all()) {
    expect((await img.getAttribute("alt")) ?? "").not.toBe("");
  }
  // The button sits directly under the field, full width.
  const field = await page.getByLabel(MESSAGES.en.emailLabel).boundingBox();
  const button = await page.getByRole("button", { name: MESSAGES.en.continueButton }).boundingBox();
  expect(field && button && Math.abs(button.width - form.width) <= 1).toBe(true);
  expect(field && button && button.y - (field.y + field.height) <= 32).toBe(true);
  // Sentence case, normal tracking (CRAFT_RULES T8): "Continue", not "CONTINUE".
  const label = page.getByRole("button", { name: MESSAGES.en.continueButton });
  await expect(label).toHaveCSS("text-transform", "none");
  await expect(label).toHaveCSS("letter-spacing", "normal");
  // Under a pointer the lime button stays lime: Astryx lays its hover layer over the button's own
  // colour, so that layer must be see-through (a solid grey one made it look disabled).
  await label.hover();
  const layer = await label.evaluate((el) =>
    getComputedStyle(el).getPropertyValue("--color-overlay-hover").trim(),
  );
  expect(layer).toMatch(/rgba?\(0,? 0,? 0(?:,| \/) ?0?\.\d+\)|#0000000d/);
  // Past the email the phone's photo goes, so the password stays near the top.
  await page.getByLabel(MESSAGES.en.emailLabel).fill("owner@corner-market.example");
  await label.click();
  await expect(page.getByLabel(MESSAGES.en.passwordLabel)).toBeVisible();
  await expect(page.locator("aside img").filter({ visible: true })).toHaveCount(phone ? 0 : 2);
});
