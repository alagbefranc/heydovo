import { expect, test } from "@playwright/test";

import { expectAccessible, inPage, shot } from "../e2e/helpers";
import { WORDS, noticeText } from "../src/lib/words";
import { COOKIES } from "../src/worker/session";
import { liveSessions, seedPerson } from "./db";
import { accessToken, call, home, openHome, pressSignOut, visit } from "./stack";

/** Signing out against the real Supabase Auth: what the page says is what happened there. */

test.skip(process.env["E2E_REAL_SKIP"] !== undefined, process.env["E2E_REAL_SKIP"] ?? "");

test("a sign-out that never arrived is not shown as one, and works when pressed again (finding 1)", async ({
  page,
  context,
}, info) => {
  const person = await seedPerson();
  await visit(context, info.testId, person.email);
  await openHome(page, person);
  await page.route("**/auth/sign-out", (route) => route.abort());
  await pressSignOut(page);
  const note = page.getByRole("alert").filter({ hasText: WORDS.notSignedOut });
  await expect(note).toBeVisible();
  await expect(home(page)).toBeVisible();
  await expect(page.getByText(noticeText("out") ?? "")).toHaveCount(0);
  expect(liveSessions(person)).toBe(1);
  expect((await context.cookies()).map((c) => c.name)).toContain(COOKIES.refresh);
  await expectAccessible(page);
  await shot(page, "24-real-not-signed-out");

  await page.unroute("**/auth/sign-out");
  await page.getByRole("button", { name: WORDS.tryAgain }).click();
  await expect(page).toHaveURL(/\/sign-in$/);
  await expect(inPage(page, noticeText("out") ?? "")).toBeVisible();
  expect(liveSessions(person)).toBe(0);
  const names = (await context.cookies()).map((c) => c.name);
  expect(names).not.toContain(COOKIES.access);
  expect(names).not.toContain(COOKIES.refresh);
});

test("a check answered after the other tab signed out does not sign this browser in again (finding 3)", async ({
  page,
  context,
}, info) => {
  // Without the browser's turns, so that the answer really comes too late.
  await context.addInitScript(() => {
    Object.defineProperty(Navigator.prototype, "locks", { get: () => undefined });
  });
  const person = await seedPerson();
  const visitor = await visit(context, info.testId, person.email);
  await openHome(page, person);

  const late = await context.newPage();
  let let_go = (): void => undefined;
  const held = new Promise<void>((resolve) => (let_go = resolve));
  let answered = (_cookies: string): void => undefined;
  const setCookie = new Promise<string>((resolve) => (answered = resolve));
  await late.route("**/auth/session", async (route) => {
    const response = await route.fetch({ headers: visitor.headers(route.request()) });
    expect(response.status()).toBe(200);
    answered(response.headers()["set-cookie"] ?? "");
    await held;
    await route.fulfill({ response });
  });
  await late.goto("/");
  const lines = (await setCookie).split("\n");
  expect(lines.some((line) => line.startsWith(`${COOKIES.access}=ey`))).toBe(true);

  await pressSignOut(page);
  await expect(page).toHaveURL(/\/sign-in$/);
  await expect(inPage(page, noticeText("out") ?? "")).toBeVisible();
  let_go();
  // The browser takes the late answer's cookies; whether Playwright's own copy of the answer sets
  // them or not, they are put here as the answer said them.
  await context.addCookies(
    lines
      .map((line) => /^([^=]+)=([^;]+)/.exec(line))
      .filter((m) => m !== null && m[2] !== "")
      .map((m) => ({
        ...{ name: m?.[1] ?? "", value: m?.[2] ?? "", domain: "localhost", path: "/" },
        ...{ httpOnly: true, secure: true, sameSite: "Strict" as const },
      })),
  );
  expect((await context.cookies()).map((c) => c.name)).toContain(COOKIES.access);

  await late.goto("/");
  await expect(late).toHaveURL(/\/sign-in$/);
  const names = (await context.cookies()).map((c) => c.name);
  expect(names).not.toContain(COOKIES.access);
  expect(names).not.toContain(COOKIES.refresh);
});

test("a copy of the cookies dies with the session, within the half minute an answer is kept (D-084)", async ({
  page,
  context,
}, info) => {
  const person = await seedPerson();
  await visit(context, info.testId, person.email);
  const copy = await openHome(page, person);
  await pressSignOut(page);
  await expect(page).toHaveURL(/\/sign-in$/);
  const access = accessToken(person.email);
  await expect
    .poll(
      async () => (await call("/auth/session", {}, { jar: copy, ip: "a thief", access })).code,
      {
        intervals: [12_000],
        timeout: 50_000,
      },
    )
    .toBe("SESSION_INVALID");
});
