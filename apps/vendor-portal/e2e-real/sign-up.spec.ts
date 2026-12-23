import { randomBytes } from "node:crypto";

import { type Page, expect, test } from "@playwright/test";

import {
  expectAccessible,
  expectErrorUnder,
  expectNoBlue,
  expectNoCspViolations,
  watchCsp,
} from "../e2e/helpers";
import { MESSAGES } from "../src/lib/i18n";
import { emailedCode, emailsSent, seedApplicant, sql } from "./db";
import { REAL_PORT, asOwnClient, signInByApi, totp } from "./stack";

/**
 * Sign-up on the real stack (D-023, D-203): a new store owner makes an account on the real
 * Supabase Auth (sign-up on, the address confirmed by a 6-digit emailed code, Turnstile's test
 * keys), sets up an authenticator app from the QR code and key the page shows, lands signed in
 * (AAL2) and sends step 1 of Get started through the real gateway. The "email" is Supabase's Send
 * Email hook writing to a table (global-setup.ts), so the code is the real one. With
 * E2E_SHOTS_DIR set (a folder outside the repository) each screen is photographed.
 */

test.skip(process.env["E2E_REAL_SKIP"] !== undefined, process.env["E2E_REAL_SKIP"] ?? "");
test.setTimeout(180_000);

test.beforeEach(async ({ context }, info) => {
  await asOwnClient(context, info.testId);
});

const origin = `http://localhost:${String(REAL_PORT)}`;
const dir = process.env["E2E_SHOTS_DIR"];
const newEmail = () => `new-owner-${randomBytes(5).toString("hex")}@example.com`;
const newPassword = () => randomBytes(18).toString("base64url");
const TURNSTILE = "XXXX.DUMMY.TOKEN.XXXX";

/** A POST to the portal's own route, as the page sends it, from a client address of its own. */
async function api(path: string, body: object, ip: string, cookie = ""): Promise<Response> {
  return fetch(`${origin}${path}`, {
    method: "POST",
    headers: { origin, "content-type": "application/json", "cf-connecting-ip": ip, cookie },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
}

async function codeFor(email: string): Promise<string> {
  await expect.poll(() => emailedCode(email), { timeout: 30_000 }).toMatch(/^\d{6}$/);
  return emailedCode(email) ?? "";
}

const other = (code: string) => (code === "000000" ? "111111" : "000000");

/** The key the authenticator page shows, as an app would take it. */
async function shownSecret(page: Page): Promise<string> {
  const text = await page.getByTestId("vp-secret").innerText();
  return text.replace(/\s/g, "");
}

for (const lang of ["en", "fr"] as const) {
  const t = MESSAGES[lang];

  test(`a new store owner creates an account, verifies the email, sets up the authenticator and lands signed in (${lang})`, async ({
    page,
    context,
  }, info) => {
    const csp = await watchCsp(page);
    const shot = async (name: string) => {
      if (dir === undefined) return;
      await page.waitForFunction(() =>
        document.getAnimations().every((a) => a.playState !== "running"),
      );
      await page.screenshot({
        path: `${dir}/${name}-${lang}-${info.project.name}.png`,
        fullPage: true,
      });
    };
    const email = newEmail();
    const password = newPassword();

    // The way in from sign-in.
    await page.goto(`/${lang}/sign-in`);
    await page.waitForLoadState("networkidle");
    await shot("0-sign-in-with-link");
    await page.getByRole("link", { name: t.signUpLink }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.signUpTitle);
    await page.waitForLoadState("networkidle");
    await shot("1-email");
    await page.getByLabel(t.emailLabel).fill(email);
    await page.getByRole("button", { name: t.continueButton }).click();

    // A password.
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.newPasswordTitle);
    await shot("2-password");
    await page.getByLabel(t.passwordLabel, { exact: true }).fill(password);
    await page.getByRole("button", { name: t.createAccountButton }).click();

    // The emailed code: a wrong one is said under the boxes; "Send a new code" sends another.
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.emailCodeTitle, {
      timeout: 30_000,
    });
    await expect(page.getByText(email, { exact: true })).toBeVisible();
    const code = await codeFor(email);
    await expectAccessible(page);
    await expectNoBlue(page);
    await shot("3-code");
    const boxes = page.getByLabel(t.codeLabel);
    await boxes.fill(other(code));
    await expectErrorUnder(boxes, page.getByRole("main").getByText(t.errEmailCode));
    await shot("3b-code-wrong");
    await page.getByRole("button", { name: t.resendCode }).click();
    await expect(page.getByText(t.resendDone)).toBeVisible({ timeout: 30_000 });
    await expect.poll(() => emailsSent(email), { timeout: 30_000 }).toBe(2);
    await shot("3c-code-resent");
    await expectAccessible(page);
    // Nothing is signed in yet, and the address is not in the URL.
    expect((await context.cookies()).map((c) => c.name)).not.toContain("__Host-vp-at");
    expect(page.url()).not.toContain("example.com");
    await page.getByLabel(t.codeLabel).fill(await codeFor(email));

    // The authenticator app: Supabase's QR code as a picture, the same key as text.
    const atEnrol = (url: URL) => url.pathname + url.search === `/${lang}/sign-up/authenticator`;
    await expect(page).toHaveURL(atEnrol, { timeout: 30_000 });
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.enrolTitle);
    const qr = page.getByRole("img", { name: t.enrolQrAlt });
    await expect(qr).toBeVisible({ timeout: 30_000 });
    // A real code, not a blank or a black tile: drawn, with dark and light squares in a QR's
    // proportions (Supabase's picture is redrawn by the Worker, src/worker/supabase-auth.ts).
    await expect
      .poll(() =>
        qr.evaluate((el: HTMLImageElement) => {
          if (!el.complete || el.naturalWidth === 0) return false;
          const canvas = document.createElement("canvas");
          canvas.width = canvas.height = 207;
          const ctx = canvas.getContext("2d");
          if (ctx === null) return false;
          ctx.fillStyle = "#fff";
          ctx.fillRect(0, 0, 207, 207);
          ctx.drawImage(el, 0, 0, 207, 207);
          const { data } = ctx.getImageData(0, 0, 207, 207);
          let dark = 0;
          for (let p = 0; p < data.length; p += 4) if ((data[p] ?? 255) < 128) dark += 1;
          const share = dark / (207 * 207);
          return share > 0.2 && share < 0.6;
        }),
      )
      .toBe(true);
    expect(
      await qr.evaluate((el: HTMLImageElement) => decodeURIComponent(el.src).split("M").length),
    ).toBeGreaterThan(300);
    expect(await shownSecret(page)).toMatch(/^[A-Z2-7]{16,}$/);
    // Still not signed in: the portal's pages send this session back to sign-in.
    expect((await context.cookies()).map((c) => c.name)).not.toContain("__Host-vp-at");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      page.viewportSize()?.width ?? 0,
    );
    await page.waitForLoadState("networkidle");
    await expectAccessible(page);
    await expectNoBlue(page);
    await shot("4-authenticator");

    if (lang === "fr") {
      // Left here and back later: signing in with the new password resumes the set-up, with a
      // new key (the old, never-used one is gone).
      const before = await shownSecret(page);
      await context.clearCookies();
      await page.goto(`/${lang}/sign-in`);
      await page.getByLabel(t.emailLabel).fill(email);
      await page.getByRole("button", { name: t.continueButton }).click();
      await page.getByLabel(t.passwordLabel).fill(password);
      await page.getByRole("button", { name: t.signInButton }).click();
      await expect(page).toHaveURL(atEnrol, { timeout: 30_000 });
      await expect(qr).toBeVisible({ timeout: 30_000 });
      expect(await shownSecret(page)).not.toBe(before);
    }

    const secret = await shownSecret(page);
    const codeBoxes = page.getByLabel(t.enrolCodeLabel);
    await codeBoxes.fill(other(totp(secret)));
    await expectErrorUnder(codeBoxes, page.getByRole("main").getByText(t.errEnrolCode));
    await shot("4b-authenticator-wrong");
    await page.getByLabel(t.enrolCodeLabel).fill(totp(secret));

    // Signed in with two steps: the portal opens.
    await expect(page).toHaveURL((url) => url.pathname === `/${lang}`, { timeout: 30_000 });
    const names = (await context.cookies()).map((c) => c.name);
    expect(names).toContain("__Host-vp-at");
    expect(names).not.toContain("__Host-vp-en");
    expect(
      sql(`select (u.email_confirmed_at is not null)::text || '|' ||
                  (select count(*) from auth.mfa_factors f where f.user_id = u.id and f.status = 'verified') || '|' ||
                  (select count(*) from auth.mfa_factors f where f.user_id = u.id)
             from auth.users u where u.email = '${email}';`),
    ).toBe("true|1|1");
    await expectNoCspViolations(page, csp);

    if (lang === "en") {
      // Into Get started: step 1 sent through the real gateway (Get started's own first read
      // cannot run here, setup.spec.ts REFUSALS_HANG, so the run goes to step 1 directly).
      await page.goto("/en/setup/business");
      await expect(page.getByRole("heading", { level: 1, name: t.groupLabel })).toBeVisible({
        timeout: 30_000,
      });
      await page.getByRole("button", { name: t.group_grocer }).click();
      await page.getByRole("button", { name: t.next }).click();
      await page.getByLabel(t.displayNameLabel).fill("Lavoie Market");
      await page.getByLabel(t.legalNameLabel).fill("Lavoie Market Inc.");
      await page.getByRole("button", { name: t.next }).click();
      await page.getByLabel(t.line1Label).fill("1 Main St");
      await page.getByLabel(t.cityLabel).fill("Winnipeg");
      await page.getByRole("combobox", { name: t.provinceLabel }).click();
      await page.getByRole("option", { name: t.prov_MB }).click();
      await page.getByLabel(t.postalCodeLabel).fill("r3c1a1");
      await page.getByRole("button", { name: t.next }).click();
      await expect(page.getByRole("heading", { level: 1, name: t.doneTitle })).toBeVisible({
        timeout: 30_000,
      });
      expect(
        sql(`select v.status from vendors.vendors v
               join vendors.vendor_staff s on s.vendor_id = v.id
               join auth.users u on u.id = s.auth_user_id where u.email = '${email}';`),
      ).toBe("applied");
    }

    // The next day: the same email, password and authenticator sign in.
    await signInByApi(origin, { email, password, secret, userId: "", vendorId: "" });
  });
}

test("an address someone else tried first: the password is the one of whoever proved the email", async () => {
  const email = newEmail();
  const theirs = newPassword();
  const mine = newPassword();
  // Someone who does not own the address asks first; no code ever reaches them.
  const squat = await api(
    "/auth/sign-up",
    { email, password: theirs, turnstileToken: TURNSTILE },
    "10.203.0.1",
  );
  expect(squat.status).toBe(200);
  // The owner signs up right after (inside Supabase's send window: no second email, the same
  // answer), and proves the address with the code.
  const own = await api(
    "/auth/sign-up",
    { email, password: mine, turnstileToken: TURNSTILE },
    "10.203.0.2",
  );
  expect(own.status).toBe(200);
  expect(await own.json()).toEqual(await squat.json());
  const code = await codeFor(email);
  const confirmed = await api(
    "/auth/sign-up/confirm",
    { email, password: mine, code },
    "10.203.0.2",
  );
  expect(confirmed.status).toBe(200);
  // The first password opens nothing; the owner's does (and goes on to the authenticator).
  const wrong = await api(
    "/auth/sign-in",
    { email, password: theirs, turnstileToken: TURNSTILE },
    "10.203.0.1",
  );
  expect(wrong.status).toBe(401);
  const right = await api(
    "/auth/sign-in",
    { email, password: mine, turnstileToken: TURNSTILE },
    "10.203.0.2",
  );
  expect(right.status).toBe(200);
  expect(await right.json()).toEqual({ next: "enrol" });
  // A used code is spent.
  const again = await api("/auth/sign-up/confirm", { email, password: theirs, code }, "10.203.0.1");
  expect(again.status).toBe(400);
});

test("an address that already has an account gets the same answer, no email, and keeps its password (no enumeration)", async () => {
  const person = await seedApplicant();
  const fresh = await api(
    "/auth/sign-up",
    { email: newEmail(), password: newPassword(), turnstileToken: TURNSTILE },
    "10.203.1.1",
  );
  const taken = await api(
    "/auth/sign-up",
    { email: person.email, password: newPassword(), turnstileToken: TURNSTILE },
    "10.203.1.2",
  );
  expect(taken.status).toBe(fresh.status);
  expect(await taken.json()).toEqual(await fresh.json());
  expect(taken.headers.getSetCookie()).toEqual(fresh.headers.getSetCookie());
  const resent = await api(
    "/auth/sign-up/resend",
    { email: person.email, turnstileToken: TURNSTILE },
    "10.203.1.2",
  );
  expect(resent.status).toBe(200);
  expect(emailsSent(person.email)).toBe(0);
  // No code confirms it, and the account's own password and authenticator still sign in.
  const guess = await api(
    "/auth/sign-up/confirm",
    { email: person.email, password: newPassword(), code: "123456" },
    "10.203.1.2",
  );
  expect(guess.status).toBe(400);
  await signInByApi(origin, person);
});

test("a sixth emailed-code try in a minute is refused, whatever address it comes from", async () => {
  const email = newEmail();
  await api(
    "/auth/sign-up",
    { email, password: newPassword(), turnstileToken: TURNSTILE },
    "10.203.2.1",
  );
  const statuses: number[] = [];
  for (let i = 0; i < 6; i++) {
    const res = await api(
      "/auth/sign-up/confirm",
      { email, password: newPassword(), code: "000000" },
      `10.203.2.${String(10 + i)}`,
    );
    statuses.push(res.status);
  }
  expect(statuses.slice(0, 5).every((s) => s === 400)).toBe(true);
  expect(statuses[5]).toBe(429);
});
