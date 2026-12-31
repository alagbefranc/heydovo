import { expect, test } from "@playwright/test";

import { COOKIES } from "../src/worker/session";
import { type SupabaseAuth, createAuth } from "../src/worker/supabase-auth";
import { ban, liveSessions, removeAccount, seedPerson } from "./db";
import {
  type Jar,
  accessToken,
  call,
  givePassword,
  passwordStep,
  sessionOf,
  signInByApi,
  totp,
} from "./stack";

/**
 * What Supabase Auth itself answers where the portal has to tell "this session is over" from "this
 * did not work": src/worker/supabase-auth.ts reads these answers, and test/ repeats them.
 */

test.skip(process.env["E2E_REAL_SKIP"] !== undefined, process.env["E2E_REAL_SKIP"] ?? "");

const supabase = (publishableKey = process.env["E2E_REAL_SUPABASE_KEY"] ?? ""): SupabaseAuth =>
  createAuth({ url: process.env["E2E_REAL_SUPABASE"] ?? "", publishableKey });

const tokensOf = (jar: Jar): { access: string; refresh: string } => ({
  access: jar[COOKIES.access] ?? "",
  refresh: (jar[COOKIES.refresh] ?? "").replace(/^\d+\./, ""),
});

test("a session counts as ended only when Supabase ended it, or has none", async () => {
  const person = await seedPerson();
  const { access, refresh } = tokensOf(await signInByApi(person));
  // Its 401 for a key it does not know, and its 403 for a token it cannot read: both leave it live.
  expect(await supabase("sb_publishable_another").logout(access)).toBe(false);
  expect(await supabase().logout(`${access.slice(0, -8)}AAAAAAAA`)).toBe(false);
  expect(liveSessions(person)).toBe(1);
  expect(await supabase().logout(access)).toBe(true);
  expect(liveSessions(person)).toBe(0);
  expect(await supabase().logout(access)).toBe(true);
  expect(await supabase().refresh(refresh)).toEqual({
    ...{ ok: false, code: "SESSION_INVALID", isOver: true },
  });

  const removed = await seedPerson();
  const last = tokensOf(await signInByApi(removed));
  await removeAccount(removed);
  expect(await supabase().logout(last.access)).toBe(true);
});

test("a refresh token someone else used leaves their session live, and is not called over", async () => {
  const person = await seedPerson();
  const { refresh } = tokensOf(await signInByApi(person));
  const theirs = await supabase().refresh(refresh);
  if (!theirs.ok) throw new Error(`the first renewal answered ${theirs.code}`);
  expect((await supabase().refresh(theirs.refreshToken)).ok).toBe(true);
  // Supabase takes a used token once more within ten seconds: a page that asked twice.
  await new Promise((resolve) => setTimeout(resolve, 11_000));
  const mine = await supabase().refresh(refresh);
  expect(mine).toEqual({ ok: false, code: "SESSION_INVALID", isOver: false });
  expect(liveSessions(person)).toBe(1);
  expect((await supabase().factors(theirs.accessToken)).ok).toBe(true);
});

test("a banned account is told what a wrong password is told, and is signed in nowhere", async ({
  page: _page,
}, info) => {
  const person = await seedPerson();
  const half = await passwordStep(person);
  const { [COOKIES.access]: access, ...jar } = await signInByApi(person);
  await ban(person);
  const [right, wrong] = [
    await givePassword(person),
    await givePassword({ ...person, password: "not-the-password-at-all" }),
  ];
  expect([right.status, right.code]).toEqual([401, "INVALID_CREDENTIALS"]);
  expect([wrong.status, wrong.code]).toEqual([right.status, right.code]);
  const code = { code: totp(person.secret ?? "") };
  const step = await call("/auth/verify", code, { jar: half, ip: info.testId });
  expect([step.status, step.code]).toEqual([401, "SESSION_INVALID"]);
  expect(step.jar[COOKIES.pending]).toBeUndefined();
  // The session from before: refused when it has to be renewed, and by the gateway when it has not.
  const assertion = accessToken(person.email);
  const check = await call("/auth/session", {}, { jar, ip: info.testId, access: assertion });
  expect([check.status, check.code]).toEqual([401, "SESSION_INVALID"]);
  const still = { ...jar, [COOKIES.access]: access ?? "" };
  const live = await call("/auth/session", {}, { jar: still, ip: info.testId, access: assertion });
  expect([live.status, live.code]).toEqual([401, "SESSION_INVALID"]);
});

test("a sign-in over an old session, or a half-done one, ends that one at Supabase", async () => {
  const person = await seedPerson();
  const old = await signInByApi(person);
  const first = await passwordStep(person, old);
  expect(liveSessions(person)).toBe(2);
  const second = await passwordStep(person, first);
  await expect.poll(() => liveSessions(person)).toBe(2);
  const code = { code: totp(person.secret ?? "") };
  const done = await call("/auth/verify", code, { jar: second, ip: person.email });
  expect(done.status).toBe(200);
  await expect.poll(() => liveSessions(person)).toBe(1);
  const kept = sessionOf(done.jar[COOKIES.access]);
  expect(kept).not.toBe(sessionOf(old[COOKIES.access]));
  const access = accessToken(person.email);
  const check = await call("/auth/session", {}, { jar: done.jar, ip: person.email, access });
  expect(check.status).toBe(200);
});
