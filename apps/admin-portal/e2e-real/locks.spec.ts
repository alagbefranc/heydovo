import { generateKeyPairSync } from "node:crypto";

import { expect, test } from "@playwright/test";

import { expectAccessible, expectNoBlue, inPage, shot } from "../e2e/helpers";
import { checkRefusal } from "../src/lib/refusals";
import { WORDS, noticeText } from "../src/lib/words";
import { COOKIES } from "../src/worker/session";
import { liveSessions, seedPerson, sql, wasLetIn } from "./db";
import {
  type Jar,
  accessToken,
  call,
  earlyInTheMinute,
  home,
  openHome,
  passwordStep,
  putCookies,
  sessionOf,
  signInByApi,
  visit,
} from "./stack";

/** The two locks (D-080) and what ends or limits a session, judged by the real services. */

test.skip(process.env["E2E_REAL_SKIP"] !== undefined, process.env["E2E_REAL_SKIP"] ?? "");

const MISMATCH = checkRefusal("UNAUTHENTICATED");

test("Google says someone else: shut, until both sign-ins are the same person's", async ({
  page,
  context,
}, info) => {
  const person = await seedPerson();
  const visitor = await visit(context, info.testId, "someone.else@example.com");
  await putCookies(context, await signInByApi(person));
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1, name: MISMATCH.title })).toBeVisible({
    timeout: 30_000,
  });
  await expect(inPage(page, MISMATCH.body)).toBeVisible();
  await expect(home(page)).toHaveCount(0);
  await expectAccessible(page);
  await expectNoBlue(page);
  await shot(page, "23-real-mismatch");

  // The same address in other capitals is the same person (D-080).
  visitor.access = accessToken(person.email.toUpperCase());
  await page.getByRole("button", { name: WORDS.reload }).click();
  await expect(home(page)).toBeVisible({ timeout: 30_000 });
});

test("Access's header has to be there, whole, in date and for this portal", async ({
  page: _page,
}, info) => {
  const person = await seedPerson();
  const jar = await signInByApi(person);
  const stranger = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
  const at = Math.floor(Date.now() / 1000);
  const headers = {
    missing: undefined,
    expired: accessToken(person.email, { iat: at - 7_200, nbf: at - 7_200, exp: at - 3_600 }),
    "another application's": accessToken(person.email, { aud: ["1".repeat(64)] }),
    "signed by a stranger": accessToken(
      person.email,
      {},
      stranger.export({ format: "pem", type: "pkcs8" }) as string,
    ),
    "a machine's": accessToken("", { email: undefined, common_name: "service" }),
  };
  for (const [what, access] of Object.entries(headers)) {
    const answer = await call("/auth/session", {}, { jar, ip: info.testId, access });
    expect([what, answer.status, answer.code]).toEqual([what, 401, "UNAUTHENTICATED"]);
    // Refused at the first lock: the session is kept, and never counted as used.
    expect(answer.jar[COOKIES.refresh]).toBe(jar[COOKIES.refresh]);
  }
  expect(wasLetIn(sessionOf(jar[COOKIES.access]))).toBe(false);
  const access = accessToken(person.email);
  expect((await call("/auth/session", {}, { jar, ip: info.testId, access })).status).toBe(200);
});

test("another site can ask nothing of the portal with the person's cookies", async ({
  page: _page,
}, info) => {
  const person = await seedPerson();
  const jar = await signInByApi(person);
  const access = accessToken(person.email);
  for (const path of ["sign-in", "verify", "enrol/start", "enrol/verify", "session", "sign-out"]) {
    const answer = await call(
      `/auth/${path}`,
      {},
      { jar, ip: info.testId, access, origin: "https://admin.example.com" },
    );
    expect([path, answer.status, answer.code]).toEqual([path, 403, "FORBIDDEN"]);
    expect(answer.jar).toEqual(jar);
  }
  expect(liveSessions(person)).toBe(1);
});

test("a password alone, put where a session goes, opens nothing", async ({
  page,
  context,
}, info) => {
  const person = await seedPerson();
  await visit(context, info.testId, person.email);
  const { [COOKIES.pending]: step = "" } = await passwordStep(person);
  const { a, r } = JSON.parse(Buffer.from(step, "base64url").toString()) as {
    a: string;
    r: string;
  };
  const later = String(Math.floor(Date.now() / 1000) + 1_800);
  const forged = { [COOKIES.access]: a, [COOKIES.refresh]: `${later}.${r}` };
  await putCookies(context, forged);
  await page.goto("/");
  await expect(page).toHaveURL(/\/sign-in$/);
  const access = accessToken(person.email);
  const answer = await call("/auth/session", {}, { jar: forged, ip: info.testId, access });
  expect([answer.status, answer.code]).toEqual([401, "SESSION_INVALID"]);
  // Nor with its refresh token alone, which Supabase renews to another one-step token.
  const alone = { [COOKIES.refresh]: `${later}.${r}` };
  const renewed = await call("/auth/session", {}, { jar: alone, ip: info.testId, access });
  expect([renewed.status, renewed.code]).toEqual([401, "SESSION_INVALID"]);
  expect(wasLetIn(sessionOf(a))).toBe(false);
});

test("a session ended elsewhere is over here, and the page says so", async ({
  page,
  context,
}, info) => {
  const person = await seedPerson();
  await visit(context, info.testId, person.email);
  await putCookies(context, await signInByApi(person));
  sql(`delete from auth.sessions where user_id = '${person.userId}'`);
  await page.goto("/");
  await expect(page).toHaveURL(/\/sign-in$/, { timeout: 30_000 });
  await expect(inPage(page, noticeText("ended") ?? "")).toBeVisible();
  const names = (await context.cookies()).map((c) => c.name);
  expect(names).not.toContain(COOKIES.access);
  expect(names).not.toContain(COOKIES.refresh);
});

/** The session's code given, and its last use, this long ago; then a new token that says so. */
function lastUsed(jar: Jar, minutes: number): Jar {
  const id = sessionOf(jar[COOKIES.access]);
  sql(`update auth.mfa_amr_claims set created_at = now() - interval '3 hours',
         updated_at = now() - interval '3 hours' where session_id = '${id}';
       insert into authsec.staff_session_seen (session_id, auth_user_id, last_seen_at)
         select id, user_id, now() - interval '${String(minutes)} minutes'
         from auth.sessions where id = '${id}';`);
  const { [COOKIES.access]: _, ...rest } = jar;
  return rest;
}

test("30 minutes without use are counted by the server, whatever the browser kept", async ({
  page: _page,
}, info) => {
  const [inTime, late] = [await seedPerson(), await seedPerson()];
  const kept = lastUsed(await signInByApi(inTime), 28);
  const lapsed = lastUsed(await signInByApi(late), 31);
  const inTimeAnswer = await call(
    "/auth/session",
    {},
    { jar: kept, ip: info.testId, access: accessToken(inTime.email) },
  );
  expect(inTimeAnswer.status).toBe(200);
  // This browser's own deadline has not passed: only the server knows better.
  const answer = await call(
    "/auth/session",
    {},
    { jar: lapsed, ip: info.testId, access: accessToken(late.email) },
  );
  expect([answer.status, answer.code]).toEqual([401, "SESSION_INVALID"]);
  expect(answer.jar[COOKIES.refresh]).toBeUndefined();
  // Supabase itself counts no 30 minutes: the portal ends the session there as it lets go of it.
  await expect.poll(() => liveSessions(late)).toBe(0);
  expect(liveSessions(inTime)).toBe(1);
});

test("the staff check is limited per session, and the page says to wait (finding 4)", async ({
  page,
  context,
}, info) => {
  const [person, other] = [await seedPerson(), await seedPerson()];
  await visit(context, info.testId, person.email);
  await earlyInTheMinute(35);
  const jar = await openHome(page, person);
  const access = accessToken(person.email);
  const codes = [];
  for (let i = 0; i < 10; i++) {
    codes.push((await call("/auth/session", {}, { jar, ip: `other-${String(i)}`, access })).status);
  }
  // Home's own check was the first of ten.
  expect(codes).toEqual([...Array<number>(9).fill(200), 429]);
  await page.reload();
  const { title } = checkRefusal("RATE_LIMITED");
  await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
  const mine = await call(
    "/auth/session",
    {},
    { jar: await signInByApi(other), ip: "other-0", access: accessToken(other.email) },
  );
  expect(mine.status).toBe(200);
});

test("signing in is limited per address, and people at work behind that address go on", async ({
  page: _page,
}, info) => {
  const person = await seedPerson();
  const jar = await signInByApi(person);
  await earlyInTheMinute();
  const ip = `${info.testId}-crowd`;
  const codes = [];
  for (let i = 0; i < 31; i++) codes.push((await call("/auth/verify", {}, { ip })).status);
  expect(codes).toEqual([...Array<number>(30).fill(401), 429]);
  const access = accessToken(person.email);
  expect((await call("/auth/session", {}, { jar, ip, access })).status).toBe(200);
});
