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
 * Sign-up's screens that need no backend, on the real Worker build (D-203): the way in from
 * sign-in, (a) the email and (b) the new password, which are one page and send nothing until (b)
 * is sent; the authenticator page's guard; and the new routes' CSRF and shape checks. The emailed
 * code, the authenticator set-up and the account itself run on the real Supabase Auth in
 * e2e-real/sign-up.spec.ts.
 */

function authCalls(page: Page): string[] {
  const calls: string[] = [];
  page.on("request", (r) => {
    if (new URL(r.url()).pathname.startsWith("/auth/")) calls.push(r.url());
  });
  return calls;
}

const ORIGIN = "http://localhost:8796";

for (const lang of ["en", "fr"] as const) {
  const t = MESSAGES[lang];

  test(`sign-in offers a new store its account, and sign-up the way back (${lang})`, async ({
    page,
  }) => {
    await page.goto(`/${lang}/sign-in`);
    await expect(page.getByText(t.signUpLead)).toBeVisible();
    const link = page.getByRole("link", { name: t.signUpLink });
    // A link in running text: underlined (WCAG 1.4.1), and not the screen's one lime action.
    await expect(link).toHaveCSS("text-decoration-line", "underline");
    await link.click();
    await expect(page).toHaveURL((url) => url.pathname + url.search === `/${lang}/sign-up`);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.signUpTitle);
    await page.getByRole("link", { name: t.haveAccountLink }).click();
    await expect(page).toHaveURL((url) => url.pathname + url.search === `/${lang}/sign-in`);
  });

  test(`sign-up (a) asks only for the email (${lang})`, async ({ page }) => {
    const csp = await watchCsp(page);
    await page.goto(`/${lang}/sign-up`);
    await expect(page.locator("html")).toHaveAttribute("lang", lang === "fr" ? "fr-CA" : "en-CA");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.signUpTitle);
    await expect(page.getByLabel(t.emailLabel)).toBeVisible();
    await expect(page.getByLabel(t.passwordLabel, { exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: t.continueButton })).toBeVisible();
    // One column, nothing wider than the phone.
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      page.viewportSize()?.width ?? 0,
    );
    await expectAccessible(page);
    await expectNoBlue(page);
    await expectNoCspViolations(page, csp);
  });

  test(`sign-up (b) asks for a new password of 12 characters or more (${lang})`, async ({
    page,
  }) => {
    const csp = await watchCsp(page);
    const calls = authCalls(page);
    await page.goto(`/${lang}/sign-up`);
    await page.getByLabel(t.emailLabel).fill("new-owner@corner.example");
    await page.getByRole("button", { name: t.continueButton }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.newPasswordTitle);
    await expect(page.getByText("new-owner@corner.example", { exact: true })).toBeVisible();
    const password = page.getByLabel(t.passwordLabel, { exact: true });
    await expect(password).toBeFocused();
    await expect(password).toHaveAttribute("type", "password");
    // A password manager offers to make and save one.
    await expect(password).toHaveAttribute("autocomplete", "new-password");
    await expect(page.getByText(t.newPasswordHint)).toBeVisible();
    // The email never travels in the address.
    expect(page.url()).not.toContain("corner");
    const create = page.getByRole("button", { name: t.createAccountButton });
    // Empty, then too short: said under the field, nothing sent.
    await create.click();
    await expectErrorUnder(password, page.getByRole("main").getByText(t.errPassword));
    await password.fill("11-chars-xx");
    await create.click();
    await expectErrorUnder(password, page.getByRole("main").getByText(t.errPasswordShort));
    await expect(password).toBeFocused();
    expect(await page.locator("[value='11-chars-xx']").count()).toBe(0);
    await expectAccessible(page);
    await expectNoBlue(page);
    // "Show password" shows what was typed (no second field to mistype), and hides it again.
    const show = page.getByLabel(t.showPassword);
    await show.check();
    await expect(password).toHaveAttribute("type", "text");
    await expect(password).toHaveValue("11-chars-xx");
    await show.uncheck();
    await expect(password).toHaveAttribute("type", "password");
    // "Change" goes back to (a) with the email kept.
    await page.getByRole("button", { name: t.changeEmail }).click();
    await expect(page.getByLabel(t.emailLabel)).toHaveValue("new-owner@corner.example");
    expect(calls).toEqual([]);
    await expectNoCspViolations(page, csp);
  });
}

test("sign-up (a) answers the same for any address, and sends nothing (no enumeration)", async ({
  page,
}) => {
  const t = MESSAGES.en;
  const others: string[] = [];
  page.on("request", (r) => {
    if (r.method() !== "GET") others.push(`${r.method()} ${r.url()}`);
  });
  const stepB = async (email: string): Promise<string> => {
    await page.goto("/en/sign-up");
    await page.getByLabel(t.emailLabel).fill(email);
    await page.getByRole("button", { name: t.continueButton }).click();
    await expect(page.getByLabel(t.passwordLabel, { exact: true })).toBeFocused();
    const html = await page.locator("main").innerHTML();
    return (
      html
        .replaceAll(email, "EMAIL")
        // Astryx measures a small button's touch area a frame after it shows: layout, not words.
        .replace(/ style="(?:--astryx-hit-inset-[a-z]+: [\d.]+px;? ?)+"/g, "")
        .replace(/(id|for|aria-[a-z]+)="[^"]*"/g, '$1=""')
    );
  };
  expect(await stepB("owner@corner-market.example")).toBe(await stepB("nobody-here@example.com"));
  expect(others).toEqual([]);
});

test("an empty or malformed email is caught under the field, before any call", async ({ page }) => {
  const t = MESSAGES.fr;
  const calls = authCalls(page);
  await page.goto("/fr/sign-up");
  const email = page.getByLabel(t.emailLabel);
  await page.getByRole("button", { name: t.continueButton }).click();
  await expectErrorUnder(email, page.getByRole("main").getByText(t.errEmail));
  await email.fill("owner-at-corner");
  await email.press("Enter");
  await expectErrorUnder(email, page.getByRole("main").getByText(t.errEmailFormat));
  await expectAccessible(page);
  expect(calls).toEqual([]);
});

test("the authenticator step needs the emailed code (or the password) first", async ({ page }) => {
  for (const lang of ["en", "fr"]) {
    await page.goto(`/${lang}/sign-up/authenticator`);
    await expect(page).toHaveURL((url) => url.pathname + url.search === `/${lang}/sign-in`);
  }
});

test("every sign-up route refuses a cross-site POST and a GET (CSRF)", async ({ request }) => {
  for (const path of [
    "/auth/sign-up",
    "/auth/sign-up/confirm",
    "/auth/sign-up/resend",
    "/auth/enrol/start",
    "/auth/enrol/verify",
  ]) {
    const evil = await request.post(path, {
      headers: { origin: "https://evil.example" },
      data: { email: "new-owner@corner.example", password: "a-long-made-up-password" },
    });
    expect(evil.status(), path).toBe(403);
    expect(evil.headers()["set-cookie"], path).toBeUndefined();
    expect((await request.get(path)).status(), path).toBe(405);
  }
});

test("the routes check what they are sent before any account is touched", async ({ request }) => {
  const post = (path: string, data: object) =>
    request.post(path, { headers: { origin: ORIGIN }, data });
  const code = async (res: Awaited<ReturnType<typeof post>>) =>
    ((await res.json()) as { error: { code: string } }).error.code;
  const password = "a-long-made-up-password";
  expect(await code(await post("/auth/sign-up", { email: "a@corner.example" }))).toBe(
    "VALIDATION_FAILED",
  );
  expect(
    await code(await post("/auth/sign-up", { email: "nope", password, turnstileToken: "t" })),
  ).toBe("EMAIL_INVALID");
  expect(
    await code(
      await post("/auth/sign-up", {
        email: "a@corner.example",
        password: "short",
        turnstileToken: "t",
      }),
    ),
  ).toBe("WEAK_PASSWORD");
  expect(
    await code(
      await post("/auth/sign-up/confirm", { email: "a@corner.example", password, code: "12" }),
    ),
  ).toBe("CODE_INVALID");
  // No enrol cookie: nothing to set up, and nothing to check a code against.
  for (const path of ["/auth/enrol/start", "/auth/enrol/verify"]) {
    const res = await post(path, { code: "123456" });
    expect(res.status(), path).toBe(401);
  }
});
