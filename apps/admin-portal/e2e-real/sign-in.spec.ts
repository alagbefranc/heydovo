import { randomUUID } from "node:crypto";

import { type Page, expect, test } from "@playwright/test";

import {
  expectAccessible,
  expectErrorUnder,
  expectFits,
  expectNoBlue,
  expectNoCspViolations,
  inPage,
  shot,
  watchCsp,
} from "../e2e/helpers";
import { checkRefusal, signInError } from "../src/lib/refusals";
import { WORDS } from "../src/lib/words";
import { COOKIES } from "../src/worker/session";
import { type Person, liveSessions, seedPerson, sql, wasLetIn } from "./db";
import {
  accessToken,
  call,
  home,
  openHome,
  printed,
  sessionOf,
  signInByApi,
  totp,
  visit,
} from "./stack";

/**
 * Signing in on the real stack (global-setup.ts): Supabase Auth judges the password, Turnstile's
 * token and the code; api-gateway judges Access's header and asks auth-security-service, which reads
 * the staff record. Who is refused, and how it is said, is in locks.spec.ts.
 */

test.skip(process.env["E2E_REAL_SKIP"] !== undefined, process.env["E2E_REAL_SKIP"] ?? "");

async function typePassword(page: Page, person: Person, password = person.password): Promise<void> {
  await page.goto("/sign-in");
  await page.waitForLoadState("networkidle");
  await page.getByLabel(WORDS.emailLabel, { exact: true }).fill(person.email);
  await page.getByRole("button", { name: WORDS.continue }).click();
  await page.getByLabel(WORDS.passwordLabel, { exact: true }).fill(password);
  await page.getByRole("button", { name: WORDS.signIn }).click();
}

const reached = (page: Page, path: string): Promise<void> =>
  expect(page).toHaveURL((url) => url.pathname === path, { timeout: 30_000 });

test("password, human check, code and both locks: a staff member is in", async ({
  page,
  context,
}, info) => {
  const csp = await watchCsp(page);
  const person = await seedPerson({ role: "support" });
  const visitor = await visit(context, info.testId, person.email);
  await typePassword(page, person);
  await reached(page, "/sign-in/code");
  await page.waitForLoadState("networkidle");
  // Nothing but the half-done step is in the browser yet, and it opens nothing.
  expect((await context.cookies()).map((c) => c.name)).toEqual([COOKIES.pending]);
  const code = totp(person.secret ?? "");
  await page.getByLabel(WORDS.codeLabel).fill(code);
  await reached(page, "/");
  await expect(home(page)).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(person.email).filter({ visible: true }).first()).toBeVisible();
  await expectAccessible(page);
  await expectFits(page);
  await shot(page, "20-real-home");
  await expectNoBlue(page);
  await expectNoCspViolations(page, csp);

  const cookies = Object.fromEntries((await context.cookies()).map((c) => [c.name, c]));
  for (const name of [COOKIES.access, COOKIES.refresh]) {
    expect(cookies[name]).toMatchObject({ httpOnly: true, secure: true, sameSite: "Strict" });
  }
  expect(cookies[COOKIES.pending]).toBeUndefined();
  expect(await page.evaluate(() => document.cookie)).toBe("");
  expect(wasLetIn(sessionOf(cookies[COOKIES.access]?.value))).toBe(true);
  await page.reload();
  await expect(home(page)).toBeVisible({ timeout: 30_000 });

  // Nothing of it was logged. A refusal first, so the capture is seen to work.
  const refused = await call("/auth/session", {}, { ip: info.testId });
  const { requestId } = refused.body["error"] as { requestId: string };
  await expect.poll(() => printed().includes(requestId)).toBe(true);
  const secrets = {
    ...{ email: person.email, password: person.password, assertion: visitor.access ?? "" },
    ...{ access: cookies[COOKIES.access]?.value ?? "", code: ` ${code} ` },
    refresh: (cookies[COOKIES.refresh]?.value ?? "").split(".")[1] ?? "",
  };
  for (const [what, value] of Object.entries(secrets)) {
    expect(value.length > 5 && !printed().includes(value), `${what} in no log line`).toBe(true);
  }
});

test("each of the four staff roles is let in", async ({ page: _page }, info) => {
  for (const role of ["owner", "support", "finance", "ops"] as const) {
    const person = await seedPerson({ role });
    const jar = await signInByApi(person);
    const access = accessToken(person.email);
    const answer = await call("/auth/session", {}, { jar, ip: info.testId, access });
    expect([role, answer.status, answer.body["email"]]).toEqual([role, 200, person.email]);
  }
});

test("a wrong password is told under its field, and makes no session", async ({
  page,
  context,
}, info) => {
  const person = await seedPerson();
  await visit(context, info.testId, person.email);
  await typePassword(page, person, "not-the-password-at-all");
  await expectErrorUnder(
    page.getByLabel(WORDS.passwordLabel, { exact: true }),
    inPage(page, signInError("INVALID_CREDENTIALS")),
  );
  expect(liveSessions(person)).toBe(0);
  expect(await context.cookies()).toEqual([]);
});

test("an address with no account is told the same as a wrong password", async ({
  page: _page,
}, info) => {
  const body = { password: "whatever-it-is-1234", turnstileToken: "XXXX.DUMMY.TOKEN.XXXX" };
  const person = await seedPerson();
  const known = await call("/auth/sign-in", { ...body, email: person.email }, { ip: info.testId });
  const nobody = await call(
    "/auth/sign-in",
    { ...body, email: `nobody-${randomUUID()}@example.com` },
    { ip: info.testId },
  );
  expect([known.status, known.code]).toEqual([401, "INVALID_CREDENTIALS"]);
  expect([nobody.status, nobody.code]).toEqual([known.status, known.code]);
});

test("a store's account with no authenticator can't set one up here", async ({
  page,
  context,
}, info) => {
  const person = await seedPerson({ role: null, hasAuthenticator: false, storeId: randomUUID() });
  await visit(context, info.testId, person.email);
  await typePassword(page, person);
  await expect(inPage(page, signInError("TWO_FACTOR_REQUIRED"))).toBeVisible({ timeout: 30_000 });
  expect(liveSessions(person)).toBe(0);
});

test("the owner made the account: the first sign-in sets up the authenticator", async ({
  page,
  context,
}, info) => {
  const csp = await watchCsp(page);
  const person = await seedPerson({ hasAuthenticator: false });
  await visit(context, info.testId, person.email);
  await typePassword(page, person);
  await reached(page, "/sign-in/authenticator");
  const key = page.locator(".ap-enrol__secret");
  await expect(key).toBeVisible({ timeout: 30_000 });
  await expect(page.getByAltText(WORDS.enrolQrAlt)).toBeVisible();
  await expectAccessible(page);
  await expectFits(page);
  await shot(page, "21-real-authenticator");
  await expectNoBlue(page);
  await expectNoCspViolations(page, csp);
  const secret = (await key.innerText()).replace(/\s/g, "");
  const enrolling = (await context.cookies()).find((c) => c.name === COOKIES.enrol)?.value ?? "";

  await page.getByLabel(WORDS.enrolCode).fill(totp(secret));
  await expect(home(page)).toBeVisible({ timeout: 30_000 });
  const factors = `select status from auth.mfa_factors where user_id = '${person.userId}'`;
  expect(sql(factors)).toBe("verified");

  // A copy of the step's cookie adds no second authenticator to an account that has one.
  const jar = { [COOKIES.enrol]: enrolling };
  const again = await call("/auth/enrol/start", {}, { jar, ip: info.testId });
  expect([again.status, again.code]).toEqual([401, "SESSION_INVALID"]);
  expect(sql(factors)).toBe("verified");

  // From then on a password alone is half a sign-in.
  await context.clearCookies();
  await typePassword(page, person);
  await reached(page, "/sign-in/code");
});

test("no staff record: the code is right, and the portal still stays shut", async ({
  page,
  context,
}, info) => {
  const store = await seedPerson({ role: null, storeId: randomUUID() });
  await visit(context, info.testId, store.email);
  await typePassword(page, store);
  await reached(page, "/sign-in/code");
  await page.waitForLoadState("networkidle");
  await page.getByLabel(WORDS.codeLabel).fill(totp(store.secret ?? ""));
  const { title, body } = checkRefusal("FORBIDDEN");
  await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.getByText(body)).toBeVisible();
  await expect(home(page)).toHaveCount(0);
  await expectAccessible(page);
  await shot(page, "22-real-no-record");
});

test("a role taken away shuts the portal at the next check", async ({ page, context }, info) => {
  const person = await seedPerson({ role: "ops" });
  await visit(context, info.testId, person.email);
  await openHome(page, person);
  sql(`delete from authsec.staff_roles where auth_user_id = '${person.userId}'`);
  await page.reload();
  await expect(
    page.getByRole("heading", { level: 1, name: checkRefusal("FORBIDDEN").title }),
  ).toBeVisible({ timeout: 30_000 });
});
