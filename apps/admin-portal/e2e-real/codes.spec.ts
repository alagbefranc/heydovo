import { expect, test } from "@playwright/test";

import { expectErrorUnder, inPage } from "../e2e/helpers";
import { signInError } from "../src/lib/refusals";
import { WORDS } from "../src/lib/words";
import { COOKIES } from "../src/worker/session";
import { liveSessions, seedPerson } from "./db";
import {
  call,
  earlyInTheMinute,
  home,
  nextMinute,
  passwordStep,
  putCookies,
  totp,
  visit,
  wrongCode,
} from "./stack";

/**
 * Wrong codes (finding 2). What ends a sign-in is counted by the server, per Supabase session, and
 * ended at Supabase: a browser that sends an older cookie again gains nothing.
 */

test.skip(process.env["E2E_REAL_SKIP"] !== undefined, process.env["E2E_REAL_SKIP"] ?? "");

test("a wrong code is told under the boxes, and the next right one signs in", async ({
  page,
  context,
}, info) => {
  const person = await seedPerson();
  await visit(context, info.testId, person.email);
  await putCookies(context, await passwordStep(person));
  await page.goto("/sign-in/code");
  await page.waitForLoadState("networkidle");
  const code = page.getByLabel(WORDS.codeLabel);
  await code.fill(wrongCode(person.secret ?? ""));
  await expectErrorUnder(code, inPage(page, signInError("CODE_INVALID")));
  await code.fill(totp(person.secret ?? ""));
  await expect(home(page)).toBeVisible({ timeout: 30_000 });
});

test("five wrong codes end the sign-in, and the page says so", async ({ page, context }, info) => {
  const person = await seedPerson();
  await visit(context, info.testId, person.email);
  await putCookies(context, await passwordStep(person));
  await page.goto("/sign-in/code");
  await page.waitForLoadState("networkidle");
  const code = page.getByLabel(WORDS.codeLabel);
  for (let i = 1; i <= 5; i++) {
    const answer = page.waitForResponse("**/auth/verify");
    await code.fill(wrongCode(person.secret ?? ""));
    await answer;
    if (i < 5) await expect(code).toHaveValue("");
  }
  await expect(page.getByRole("heading", { level: 1, name: WORDS.lockedTitle })).toBeVisible();
  expect(liveSessions(person)).toBe(0);
});

test("the same old cookie sent again each time is stopped by the server all the same", async ({
  page: _page,
}, info) => {
  test.setTimeout(180_000);
  const person = await seedPerson();
  await earlyInTheMinute();
  // The cookie of the first try, whose own count says none were wrong, sent every time.
  const jar = await passwordStep(person);
  expect(jar[COOKIES.pending]).toBeDefined();
  for (let i = 0; i < 5; i++) {
    const wrong = { code: wrongCode(person.secret ?? "") };
    const answer = await call("/auth/verify", wrong, { jar, ip: `${info.testId}-${String(i)}` });
    expect([answer.status, answer.code]).toEqual([401, "CODE_INVALID"]);
  }
  expect(liveSessions(person)).toBe(1);
  const right = (ip: string) =>
    call("/auth/verify", { code: totp(person.secret ?? "") }, { jar, ip });
  const sixth = await right(`${info.testId}-6`);
  expect([sixth.status, sixth.code]).toEqual([429, "TOO_MANY_CODES"]);
  expect(liveSessions(person)).toBe(0);

  // The minute's count starts again; the session it was for does not.
  await nextMinute();
  const later = await right(`${info.testId}-7`);
  expect([later.status, later.code]).toEqual([401, "SESSION_INVALID"]);
});
