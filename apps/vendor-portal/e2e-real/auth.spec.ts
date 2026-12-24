import { type BrowserContext, type Page, expect, test } from "@playwright/test";

import {
  expectAccessible,
  expectErrorUnder,
  expectNoBlue,
  expectNoCspViolations,
  watchCsp,
} from "../e2e/helpers";
import { MESSAGES } from "../src/lib/i18n";
import { seedVendorPerson } from "./db";
import { createAuth } from "../src/worker/supabase-auth";
import { earlyInTheMinute, REAL_PORT, type Person, asOwnClient, totp } from "./stack";

/**
 * Sign-in end to end on the real stack (global-setup.ts): Supabase Auth checks the password, the
 * Turnstile token and the authenticator code; the landing page reads the store through the real
 * gateway, auth-security-service and vendor-service.
 */

test.skip(process.env["E2E_REAL_SKIP"] !== undefined, process.env["E2E_REAL_SKIP"] ?? "");

test.beforeEach(async ({ context }, info) => {
  await asOwnClient(context, info.testId);
});

const en = MESSAGES.en;

async function passwordStep(
  page: Page,
  person: Pick<Person, "email" | "password">,
  lang: "en" | "fr" = "en",
) {
  const t = MESSAGES[lang];
  await page.goto(`/${lang}/sign-in`);
  await page.waitForLoadState("networkidle");
  // Step (a), the email, then step (b), the password: one form, one call at (b).
  await page.getByLabel(t.emailLabel).fill(person.email);
  await page.getByRole("button", { name: t.continueButton }).click();
  await page.getByLabel(t.passwordLabel).fill(person.password);
  await page.getByRole("button", { name: t.signInButton }).click();
}

async function signIn(page: Page, person: Person, lang: "en" | "fr" = "en") {
  const t = MESSAGES[lang];
  await passwordStep(page, person, lang);
  await expect(page).toHaveURL((url) => url.pathname + url.search === `/${lang}/sign-in/2fa`, {
    timeout: 30_000,
  });
  await page.waitForLoadState("networkidle");
  if (person.secret === undefined) throw new Error("no authenticator");
  await page.getByLabel(t.codeLabel).fill(totp(person.secret));
  await expect(page).toHaveURL((url) => url.pathname + url.search === `/${lang}`, {
    timeout: 30_000,
  });
  // The store's name comes from the page's own call: the page is live (hydrated) once it shows.
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible({ timeout: 30_000 });
}

async function sessionCookies(context: BrowserContext) {
  return Object.fromEntries((await context.cookies()).map((c) => [c.name, c]));
}

for (const lang of ["en", "fr"] as const) {
  const t = MESSAGES[lang];
  test(`a store owner signs in with password and code and sees the store (${lang})`, async ({
    page,
    context,
  }) => {
    const csp = await watchCsp(page);
    const person = await seedVendorPerson({ storeName: "Épicerie Lavoie" });
    await passwordStep(page, person, lang);
    await expect(page).toHaveURL((url) => url.pathname + url.search === `/${lang}/sign-in/2fa`, {
      timeout: 30_000,
    });
    await page.waitForLoadState("networkidle");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.codeTitle);
    await expectAccessible(page);
    await expectNoBlue(page);
    if (person.secret === undefined) throw new Error("no authenticator");
    await page.getByLabel(t.codeLabel).fill(totp(person.secret));
    await expect(page).toHaveURL((url) => url.pathname + url.search === `/${lang}`, {
      timeout: 30_000,
    });
    await expect(page.getByRole("heading", { level: 1, name: t.home_none })).toBeVisible({
      timeout: 30_000,
    });
    await expect(
      page.getByText("Épicerie Lavoie", { exact: true }).filter({ visible: true }),
    ).toHaveCount(1);
    // Approved, with no opening hours: closed to customers for now.
    await expect(
      page.getByText(t.pillClosed, { exact: true }).filter({ visible: true }),
    ).toHaveCount(1);
    // The signed-in moment, once.
    await expect(page.getByText(t.welcomeTitle)).toBeVisible();
    await expectAccessible(page);
    await expectNoBlue(page);
    await expectNoCspViolations(page, csp);
    await page.reload();
    await expect(page.getByRole("heading", { level: 1, name: t.home_none })).toBeVisible({
      timeout: 30_000,
    });
    await expect(page.getByText(t.welcomeTitle)).toHaveCount(0);
    const cookies = await sessionCookies(context);
    for (const name of ["__Host-vp-at", "__Host-vp-rt"]) {
      expect(cookies[name]?.httpOnly).toBe(true);
      expect(cookies[name]?.secure).toBe(true);
      expect(cookies[name]?.sameSite).toBe("Strict");
    }
    expect(cookies["__Host-vp-mfa"]).toBeUndefined();
    // No token is readable from the page.
    expect(await page.evaluate(() => document.cookie)).toBe("");
  });
}

test("another person signing in finds nothing the last one kept on this device (D-207)", async ({
  page,
  context,
}) => {
  const KEPT = ["vp-draft-business", "vp-draft-where", "vp-draft-catalogue", "vp-group"];
  const keep = () =>
    page.evaluate((keys) => {
      for (const key of keys) localStorage.setItem(key, "kept");
    }, KEPT);
  const left = () =>
    page.evaluate((keys) => keys.filter((key) => localStorage.getItem(key) !== null), KEPT);
  // The session ends without "Sign out", as when it idles out: nobody is on the page any more.
  const ends = async () => {
    await page.goto("/robots.txt");
    await context.clearCookies();
  };
  const ama = await seedVendorPerson({ storeName: "Ama Foods" });
  await signIn(page, ama);
  await keep();
  await ends();
  await signIn(page, ama);
  expect(await left()).toEqual(KEPT);
  await ends();
  // A wrong password is nobody yet: nothing goes.
  const kofi = await seedVendorPerson({ storeName: "Kofi Repairs" });
  await passwordStep(page, { email: kofi.email, password: "wrong-password-123" });
  await expect(page.getByText(en.errCredentials).first()).toBeVisible({ timeout: 30_000 });
  expect(await left()).toEqual(KEPT);
  await signIn(page, kofi);
  expect(await left()).toEqual([]);
});

test("a wrong password and an unknown email get the same one message", async ({ page }) => {
  const person = await seedVendorPerson();
  await passwordStep(page, { email: person.email, password: "wrong-password-123" });
  await expect(page.getByText(en.errCredentials).first()).toBeVisible({ timeout: 30_000 });
  await passwordStep(page, { email: "nobody-here@example.com", password: "wrong-password-123" });
  await expect(page.getByText(en.errCredentials).first()).toBeVisible({ timeout: 30_000 });
  await expect(page).toHaveURL(/\/en\/sign-in$/);
});

test("a wrong code is refused, and the right one still works after it", async ({ page }) => {
  const person = await seedVendorPerson();
  await passwordStep(page, person);
  await expect(page).toHaveURL(/\/en\/sign-in\/2fa$/, { timeout: 30_000 });
  await page.waitForLoadState("networkidle");
  if (person.secret === undefined) throw new Error("no authenticator");
  const right = totp(person.secret);
  const wrong = right === "000000" ? "111111" : "000000";
  await page.getByLabel(en.codeLabel).fill(wrong);
  await expect(page.getByText(en.errCode).first()).toBeVisible({ timeout: 30_000 });
  await page.getByLabel(en.codeLabel).fill(totp(person.secret));
  await expect(page).toHaveURL(/\/en$/, { timeout: 30_000 });
});

test("a sign-in without an authenticator (AAL1) is refused and leaves no session", async ({
  page,
  context,
}) => {
  const person = await seedVendorPerson({ factor: false });
  await passwordStep(page, person);
  await expect(
    page.getByText(en.errNoFactor.split("{email}")[0]?.trim() ?? "").first(),
  ).toBeVisible({
    timeout: 30_000,
  });
  await expect(page).toHaveURL(/\/en\/sign-in$/);
  const cookies = await sessionCookies(context);
  expect(cookies["__Host-vp-at"]).toBeUndefined();
  expect(cookies["__Host-vp-rt"]).toBeUndefined();
  expect(cookies["__Host-vp-mfa"]).toBeUndefined();
});

test("a session revoked at Supabase Auth ends here at the next step", async ({ page, context }) => {
  const person = await seedVendorPerson();
  await signIn(page, person);
  await expect(page.getByRole("heading", { level: 1, name: en.home_none })).toBeVisible({
    timeout: 30_000,
  });
  const access = (await sessionCookies(context))["__Host-vp-at"]?.value;
  if (access === undefined) throw new Error("no access cookie");
  // Sign out everywhere at Supabase Auth itself (as "sign out all devices" or staff would).
  const out = await fetch(`${process.env["E2E_REAL_SUPABASE"] ?? ""}/auth/v1/logout?scope=global`, {
    method: "POST",
    headers: {
      apikey: process.env["E2E_REAL_SUPABASE_KEY"] ?? "",
      authorization: `Bearer ${access}`,
    },
  });
  expect(out.status).toBe(204);
  // The access token may live up to an hour; drop it so the Worker must use the refresh token.
  await context.clearCookies({ name: "__Host-vp-at" });
  await page.reload();
  await expect(page).toHaveURL(/\/en\/sign-in\?r=ended$/, { timeout: 30_000 });
  await expect(page.getByText(en.noticeEnded)).toBeVisible();
  const cookies = await sessionCookies(context);
  expect(cookies["__Host-vp-rt"]).toBeUndefined();
});

test("signing out ends the session at Supabase Auth too", async ({ page, context }) => {
  const person = await seedVendorPerson();
  await signIn(page, person);
  const before = await sessionCookies(context);
  // The cookie holds the idle deadline, then the token.
  const refresh = before["__Host-vp-rt"]?.value.replace(/^\d+\./, "");
  expect(refresh).toMatch(/^[^.]+$/);
  // Sign out is at the menu's foot (on a phone the menu opens from More).
  const more = page.getByRole("button", { name: en.navMore });
  if (await more.isVisible()) await more.click();
  await page.getByRole("button", { name: en.signOut }).filter({ visible: true }).click();
  await expect(page).toHaveURL(/\/en\/sign-in\?r=out$/, { timeout: 30_000 });
  await expect(page.getByText(en.noticeOut)).toBeVisible();
  expect(await sessionCookies(context)).toEqual({});
  // The old refresh token no longer works.
  const again = await fetch(
    `${process.env["E2E_REAL_SUPABASE"] ?? ""}/auth/v1/token?grant_type=refresh_token`,
    {
      method: "POST",
      headers: {
        apikey: process.env["E2E_REAL_SUPABASE_KEY"] ?? "",
        "content-type": "application/json",
      },
      body: JSON.stringify({ refresh_token: refresh }),
    },
  );
  expect(again.status).toBe(400);
});

test("five wrong codes end the code step: back to sign-in, saying why (review H1)", async ({
  page,
  context,
}) => {
  const person = await seedVendorPerson();
  await passwordStep(page, person);
  await expect(page).toHaveURL(/\/en\/sign-in\/2fa$/, { timeout: 30_000 });
  await page.waitForLoadState("networkidle");
  if (person.secret === undefined) throw new Error("no authenticator");
  const pending = (await sessionCookies(context))["__Host-vp-mfa"]?.value;
  const wrong = totp(person.secret) === "000000" ? "111111" : "000000";
  for (let i = 1; i < 5; i += 1) {
    await page.getByLabel(en.codeLabel).fill(wrong);
    await expect(page.getByText(en.errCode).first()).toBeVisible({ timeout: 30_000 });
  }
  await page.getByLabel(en.codeLabel).fill(wrong);
  await expect(page).toHaveURL(/\/en\/sign-in\?r=codes$/, { timeout: 30_000 });
  await expect(page.getByText(en.noticeCodes)).toBeVisible();
  expect((await sessionCookies(context))["__Host-vp-mfa"]).toBeUndefined();
  // A kept copy of the pending cookie is worth nothing: its session ended at Supabase Auth.
  if (pending === undefined) throw new Error("no pending cookie");
  const res = await page.request.post("/auth/verify", {
    headers: {
      origin: `http://localhost:${String(REAL_PORT)}`,
      cookie: `__Host-vp-mfa=${pending}`,
      "content-type": "application/json",
    },
    data: { code: totp(person.secret) },
  });
  expect(res.status()).not.toBe(200);
  expect((await sessionCookies(context))["__Host-vp-at"]).toBeUndefined();
});

test("Supabase Auth refuses a sign-in whose Turnstile check fails (review H2)", async () => {
  // The same Auth and database, with Cloudflare's always-fail secret (global-setup.ts): the
  // portal's own client, so this is the code and mapping the Worker uses.
  const person = await seedVendorPerson();
  // GoTrue serves its API at the root, Supabase's gateway at /auth/v1: strip the prefix here.
  const direct = createAuth({
    url: "http://unused",
    publishableKey: "unused",
    fetch: (input, init) =>
      fetch(
        (input instanceof Request ? input.url : input.toString()).replace(
          "http://unused/auth/v1",
          process.env["E2E_REAL_AUTH_REFUSING"] ?? "",
        ),
        init,
      ),
  });
  const refused = await direct.password(person.email, person.password, "XXXX.DUMMY.TOKEN.XXXX");
  expect(refused).toEqual({ ok: false, code: "CAPTCHA_FAILED" });
});

test("an expired access token is renewed from the refresh token, both rotated (review M1)", async ({
  page,
  context,
}) => {
  const person = await seedVendorPerson();
  await signIn(page, person);
  const before = await sessionCookies(context);
  await context.clearCookies({ name: "__Host-vp-at" });
  await page.reload();
  await expect(page.getByRole("heading", { level: 1, name: en.home_none })).toBeVisible({
    timeout: 30_000,
  });
  const after = await sessionCookies(context);
  expect(after["__Host-vp-at"]?.value).toBeDefined();
  const token = (c: { value: string } | undefined) => c?.value.replace(/^\d+\./, "");
  expect(token(after["__Host-vp-rt"])).not.toBe(token(before["__Host-vp-rt"]));
});

test("a link from another site lands signed in, through one same-origin bounce (review M3)", async ({
  page,
}) => {
  const person = await seedVendorPerson();
  await signIn(page, person);
  // about:blank is another site: the click is a cross-site navigation, without Strict cookies.
  await page.goto("about:blank");
  await page.setContent(`<a href="http://localhost:${String(REAL_PORT)}/en">open</a>`);
  await page.getByRole("link", { name: "open" }).click();
  await expect(page.getByRole("heading", { level: 1, name: en.home_none })).toBeVisible({
    timeout: 30_000,
  });
  await expect(page).toHaveURL(/\/en$/);
});

test("the 31st auth request in a minute from one client is refused (review H1)", async ({
  page,
}, info) => {
  // Wrong passwords for different (made-up) accounts: only the per-IP limit can refuse. Each
  // project is its own client: the two run at once and would otherwise share one budget.
  const ip = info.project.name === "chromium-mobile-390" ? "10.255.255.31" : "10.255.255.32";
  const statuses: number[] = [];
  await earlyInTheMinute();
  for (let i = 0; i < 31; i += 1) {
    const res = await page.request.post("/auth/sign-in", {
      headers: {
        origin: `http://localhost:${String(REAL_PORT)}`,
        "content-type": "application/json",
        "cf-connecting-ip": ip,
      },
      data: {
        email: `nobody-${String(i)}@example.com`,
        password: "wrong-password-123",
        turnstileToken: "XXXX.DUMMY.TOKEN.XXXX",
      },
    });
    statuses.push(res.status());
  }
  expect(statuses.slice(0, 30).every((s) => s === 401)).toBe(true);
  expect(statuses[30]).toBe(429);
});

test("a wrong password shows under the password field, the email kept (redesign)", async ({
  page,
}) => {
  const person = await seedVendorPerson();
  const calls: string[] = [];
  page.on("request", (r) => {
    if (new URL(r.url()).pathname.startsWith("/auth/")) calls.push(new URL(r.url()).pathname);
  });
  await passwordStep(page, { email: person.email, password: "wrong-password-123" });
  const password = page.getByLabel(en.passwordLabel);
  await expectErrorUnder(password, page.getByRole("main").getByText(en.errCredentials));
  await expect(password).toHaveValue("");
  await expect(password).toBeFocused();
  await expect(page.getByText(person.email, { exact: true })).toBeVisible();
  // One password grant for the two steps.
  expect(calls).toEqual(["/auth/sign-in"]);
  await expectAccessible(page);
  await expectNoBlue(page);
});

test("no authenticator (TWO_FACTOR_REQUIRED) shows under the password field (redesign)", async ({
  page,
}) => {
  const person = await seedVendorPerson({ factor: false });
  await passwordStep(page, person, "fr");
  const text = MESSAGES.fr.errNoFactor.split("{email}")[0]?.trim() ?? "";
  await expectErrorUnder(
    page.getByLabel(MESSAGES.fr.passwordLabel),
    page.getByRole("main").getByText(text),
  );
});

test("the per-account rate limit shows under the password field (redesign)", async ({ page }) => {
  const person = await seedVendorPerson();
  await earlyInTheMinute();
  // Ten wrong sign-ins for this account from another client use up its minute.
  for (let i = 0; i < 10; i += 1) {
    await page.request.post("/auth/sign-in", {
      headers: {
        origin: `http://localhost:${String(REAL_PORT)}`,
        "content-type": "application/json",
        "cf-connecting-ip": `10.254.0.${String(i + 1)}`,
      },
      data: {
        email: person.email,
        password: "wrong-password-123",
        turnstileToken: "XXXX.DUMMY.TOKEN.XXXX",
      },
    });
  }
  await passwordStep(page, person);
  await expectErrorUnder(
    page.getByLabel(en.passwordLabel),
    page.getByRole("main").getByText(en.errRateLimited),
  );
  await expect(page).toHaveURL(/\/en\/sign-in$/);
});

test("the code is six boxes: typing, backspace and paste all work (redesign)", async ({ page }) => {
  const person = await seedVendorPerson();
  await passwordStep(page, person);
  await expect(page).toHaveURL(/\/en\/sign-in\/2fa$/, { timeout: 30_000 });
  await page.waitForLoadState("networkidle");
  if (person.secret === undefined) throw new Error("no authenticator");
  const code = page.getByLabel(en.codeLabel);
  await expect(code).toHaveAttribute("autocomplete", "one-time-code");
  await expect(code).toHaveAttribute("inputmode", "numeric");
  await expect(code).toBeFocused();
  const boxes = page.locator(".vp-otp__cell");
  await expect(boxes).toHaveCount(6);
  await page.keyboard.type("12");
  await expect(boxes.nth(0)).toHaveText("1");
  await expect(boxes.nth(1)).toHaveText("2");
  await expect(boxes.nth(2)).toHaveClass(/is-active/);
  await page.keyboard.press("Backspace");
  await expect(boxes.nth(1)).toHaveText("");
  await expect(boxes.nth(1)).toHaveClass(/is-active/);
  await page.keyboard.press("Backspace");
  await expectAccessible(page);
  await expectNoBlue(page);
  // A pasted code (with a space, as some apps copy it) fills every box and is sent.
  const right = totp(person.secret);
  // The checks above tab through the page and blur it: paste goes where the person clicks.
  await code.focus();
  await page.evaluate(
    (text) => {
      const data = new DataTransfer();
      data.setData("text/plain", text);
      document.activeElement?.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }),
      );
    },
    `${right.slice(0, 3)} ${right.slice(3)}`,
  );
  await expect(page).toHaveURL(/\/en$/, { timeout: 30_000 });
});

test("a wrong code shows under the boxes, which empty for the next try (redesign)", async ({
  page,
}) => {
  const person = await seedVendorPerson();
  await passwordStep(page, person, "fr");
  await expect(page).toHaveURL(/\/fr\/sign-in\/2fa$/, { timeout: 30_000 });
  await page.waitForLoadState("networkidle");
  if (person.secret === undefined) throw new Error("no authenticator");
  const wrong = totp(person.secret) === "000000" ? "111111" : "000000";
  const code = page.getByLabel(MESSAGES.fr.codeLabel);
  await code.fill(wrong);
  await expectErrorUnder(code, page.getByRole("main").getByText(MESSAGES.fr.errCode));
  await expect(code).toHaveValue("");
  await expect(code).toBeFocused();
  await expect(page.locator(".vp-otp__cell").first()).toHaveText("");
  await expectAccessible(page);
  await expectNoBlue(page);
});

test("five wrong codes end on the locked-out panel (redesign)", async ({ page }) => {
  const person = await seedVendorPerson();
  await passwordStep(page, person);
  await expect(page).toHaveURL(/\/en\/sign-in\/2fa$/, { timeout: 30_000 });
  await page.waitForLoadState("networkidle");
  if (person.secret === undefined) throw new Error("no authenticator");
  const wrong = totp(person.secret) === "000000" ? "111111" : "000000";
  for (let i = 1; i < 5; i += 1) {
    await page.getByLabel(en.codeLabel).fill(wrong);
    await expect(page.getByText(en.errCode).first()).toBeVisible({ timeout: 30_000 });
  }
  await page.getByLabel(en.codeLabel).fill(wrong);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(en.lockedTitle, {
    timeout: 30_000,
  });
  // The panel is server-rendered after the redirect: a click before hydration does nothing.
  await page.waitForLoadState("networkidle");
  await page.getByRole("button", { name: en.signInAgain }).click();
  await expect(page.getByLabel(en.emailLabel)).toBeFocused();
});
